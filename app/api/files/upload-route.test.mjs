import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRoots = globalThis.__piAllowedRootsCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
process.env.PI_WEB_FILE_SANDBOX = "1"; // 合并：上游安全测试假设文件沙箱强制执行（本地默认关，测试内显式开）
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRoots;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { POST } = await jiti.import("./[...path]/route.ts");
const { encodeFilePathForApi } = await jiti.import("../../../lib/file-paths.ts");
const { NextRequest } = await jiti.import("next/server");

function fixture() {
  const directory = fs.mkdtempSync(path.join(base, "files-"));
  globalThis.__piAllowedRootsCache = { roots: new Set([directory]), expiresAt: Date.now() + 60_000 };
  const destination = path.join(directory, "important.txt");
  fs.writeFileSync(destination, "original contents");
  return { directory, destination };
}

async function upload(directory, strategy = "overwrite", names = ["important.txt"], contentsOrEnsure = "replacement", pathsOrEnsure = false) {
  // Upstream wire form: directory encoded into the URL path segments (lib/file-upload-client
  // uploadFiles/upload-check). Regression: catch-all segments carry no leading slash, so a naive
  // join turns unix absolute paths relative ("home/…" → "path must be absolute" 400) while windows
  // drive-letter paths survive by luck — the route must restore them via filePathFromApiSegments.
  // The multipart directory field (fork evolution) is also appended; the route accepts both forms.
  const contents = contentsOrEnsure === true ? "replacement" : contentsOrEnsure;
  const ensure = contentsOrEnsure === true || pathsOrEnsure === true;
  const paths = Array.isArray(pathsOrEnsure) ? pathsOrEnsure : [];
  const encoded = encodeFilePathForApi(directory);
  const form = new FormData();
  form.append("directory", directory);
  for (const name of names) form.append("files", new File([contents], name));
  for (const uploadPath of paths) form.append("paths", uploadPath);
  return POST(new NextRequest(`http://localhost/api/files/${encoded}?type=upload&conflict=${strategy}${ensure ? "&ensure=1" : ""}`, {
    method: "POST", headers: { host: "localhost" }, body: form,
  }), { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
}

async function uploadViaUrlPath(directory, type = "upload", names = ["important.txt"]) {
  const form = new FormData();
  for (const name of names) form.append("files", new File(["replacement"], name));
  const encoded = encodeFilePathForApi(directory);
  const segments = encoded.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  return POST(new NextRequest(
    `http://localhost/api/files/${encoded}?type=${type}&conflict=skip${type === "upload" ? "&ensure=1" : ""}`,
    { method: "POST", headers: { host: "localhost" }, body: form },
  ), { params: Promise.resolve({ path: segments }) });
}

test("url-path directory form restores the leading slash for unix absolute paths (upload)", async () => {
  const { directory } = fixture();
  const response = await uploadViaUrlPath(directory, "upload", ["important.txt", "fresh.txt"]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { uploaded: ["fresh.txt"], skipped: ["important.txt"], errors: [] });
  assert.equal(fs.readFileSync(path.join(directory, "fresh.txt"), "utf8"), "replacement");
  assert.equal(fs.readFileSync(path.join(directory, "important.txt"), "utf8"), "original contents");
});

test("url-path directory form restores the leading slash for unix absolute paths (upload-check)", async () => {
  const { directory } = fixture();
  const form = new FormData(); // upload-check 无文件也不需要 body 文件，但 POST 需要 multipart 或 JSON
  const encoded = encodeFilePathForApi(directory);
  const segments = encoded.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  const response = await POST(new NextRequest(
    `http://localhost/api/files/${encoded}?type=upload-check&conflict=skip`,
    { method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ fileNames: ["important.txt"] }) },
  ), { params: Promise.resolve({ path: segments }) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.conflicts, ["important.txt"]);
});

test("windows drive-letter directory in url path stays absolute", async () => {
  const fixtureRoot = path.dirname(fixture().directory);
  globalThis.__piAllowedRootsCache = { roots: new Set(["C:/workspace/proj"]), expiresAt: Date.now() + 60_000 };
  const form = new FormData();
  form.append("files", new File(["replacement"], "important.txt"));
  const response = await POST(new NextRequest(
    "http://localhost/api/files/C:/workspace/proj?type=upload&conflict=skip&ensure=1",
    { method: "POST", headers: { host: "localhost" }, body: form },
  ), { params: Promise.resolve({ path: ["D:", "workspace", "proj"] }) });
  // Linux 测试机上该目录不存在 → 404/403，但绝不能再是 "path must be absolute"（回归锚点）
  const body = await response.json();
  assert.notEqual(body.error, "path must be absolute");
  void fixtureRoot;
});

for (const partial of [false, true]) {
  test(`failed overwrite preserves original and cleans staging (partial write: ${partial})`, async (t) => {
    const { directory, destination } = fixture();
    const write = fs.promises.writeFile;
    let injected = false;
    t.mock.method(fs.promises, "writeFile", async (target, ...args) => {
      if (String(target).startsWith(directory + path.sep)) {
        injected = true;
        if (partial) await write(target, "partial replacement", args[1]);
        throw Object.assign(new Error("simulated ENOSPC"), { code: "ENOSPC" });
      }
      return write(target, ...args);
    });
    const response = await upload(directory);
    assert.equal(injected, true);
    assert.equal(response.status, 207);
    assert.deepEqual(await response.json(), {
      uploaded: [], skipped: [], errors: [{ name: "important.txt", error: "simulated ENOSPC" }],
    });
    assert.equal(fs.readFileSync(destination, "utf8"), "original contents");
    assert.deepEqual(fs.readdirSync(directory), ["important.txt"]);
  });
}

test("failed replacement rename preserves original and cleans staging", async (t) => {
  const { directory, destination } = fixture();
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === destination) {
      assert.equal(fs.readFileSync(from, "utf8"), "replacement");
      assert.equal(fs.readFileSync(to, "utf8"), "original contents");
      throw Object.assign(new Error("simulated EACCES"), { code: "EACCES" });
    }
    return rename(from, to);
  });
  const response = await upload(directory);
  assert.equal(response.status, 207);
  assert.equal((await response.json()).errors[0].error, "simulated EACCES");
  assert.equal(fs.readFileSync(destination, "utf8"), "original contents");
  assert.deepEqual(fs.readdirSync(directory), ["important.txt"]);
});

test("successful overwrite and fresh upload leave only complete destination files", async () => {
  const { directory, destination } = fixture();
  const response = await upload(directory, "overwrite", ["important.txt", "new.txt"]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { uploaded: ["important.txt", "new.txt"], skipped: [], errors: [] });
  assert.equal(fs.readFileSync(destination, "utf8"), "replacement");
  assert.equal(fs.readFileSync(path.join(directory, "new.txt"), "utf8"), "replacement");
  assert.deepEqual(fs.readdirSync(directory).sort(), ["important.txt", "new.txt"]);
});

test("refuses a destination changed to a link while the replacement is staged", async (t) => {
  const { directory, destination } = fixture();
  const outside = fs.mkdtempSync(path.join(base, "changed-outside-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "private contents");
  const write = fs.promises.writeFile;
  t.mock.method(fs.promises, "writeFile", async (target, ...args) => {
    const result = await write(target, ...args);
    if (String(target).startsWith(directory + path.sep)) {
      fs.unlinkSync(destination);
      fs.symlinkSync(outside, destination, process.platform === "win32" ? "junction" : "dir");
    }
    return result;
  });
  const response = await upload(directory);
  assert.equal(response.status, 207);
  assert.equal((await response.json()).errors[0].error, "Cannot replace a directory or symbolic link");
  assert.equal(fs.lstatSync(destination).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "private contents");
  assert.deepEqual(fs.readdirSync(directory), ["important.txt"]);
});

test("one file may fill the per-file limit, and one byte more is refused (fork hardening)", async () => {
  // The fork's local-API hardening caps a single upload at 25MB on top of the
  // upstream 100MB total (commit 3961834d), so the per-file cap fires first.
  const { directory } = fixture();
  const limit = 25 * 1024 * 1024;

  const atLimit = await upload(directory, "error", ["full.bin"], Buffer.alloc(limit));
  assert.equal(atLimit.status, 200);
  assert.deepEqual(await atLimit.json(), { uploaded: ["full.bin"], skipped: [], errors: [] });
  assert.equal(fs.statSync(path.join(directory, "full.bin")).size, limit);

  const over = await upload(directory, "error", ["over.bin"], Buffer.alloc(limit + 1));
  assert.equal(over.status, 413);
  assert.deepEqual(await over.json(), { error: "Each upload must be 25MB or smaller" });
  assert.deepEqual(fs.readdirSync(directory).sort(), ["full.bin", "important.txt"]);
});

test("files that pass the per-file limit only together exceed the total, refused before any write", async () => {
  // Four 25MB files plus a 1KB filler each clear nothing per-file but sum past
  // the upstream 100MB total, while the multipart body stays under the 101MB
  // request-parse cap so the refusal comes from the total check, before any
  // file is written.
  const { directory } = fixture();
  const chunk = Buffer.alloc(25 * 1024 * 1024);
  const encoded = encodeFilePathForApi(directory);
  const form = new FormData();
  form.append("directory", directory);
  for (const name of ["a.bin", "b.bin", "c.bin", "d.bin"]) form.append("files", new File([chunk], name));
  form.append("files", new File([Buffer.alloc(1024)], "e.bin"));
  const response = await POST(new NextRequest(`http://localhost/api/files/${encoded}?type=upload&conflict=error`, {
    method: "POST", headers: { host: "localhost" }, body: form,
  }), { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "Uploads must total 100MB or less" });
  assert.deepEqual(fs.readdirSync(directory), ["important.txt"]);
});

test("error and skip conflict strategies preserve the existing file", async () => {
  const { directory, destination } = fixture();
  assert.equal((await upload(directory, "error")).status, 409);
  const response = await upload(directory, "skip");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { uploaded: [], skipped: ["important.txt"], errors: [] });
  assert.equal(fs.readFileSync(destination, "utf8"), "original contents");
});

test("overwrite refuses directories and directory links without touching their targets", async () => {
  const { directory } = fixture();
  const outside = fs.mkdtempSync(path.join(base, "outside-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "private contents");
  fs.mkdirSync(path.join(directory, "folder"));
  fs.symlinkSync(outside, path.join(directory, "linked"), process.platform === "win32" ? "junction" : "dir");
  const response = await upload(directory, "overwrite", ["folder", "linked"]);
  assert.equal(response.status, 207);
  const body = await response.json();
  assert.deepEqual(body.uploaded, []);
  assert.deepEqual(body.errors.map((entry) => entry.name), ["folder", "linked"]);
  assert.equal(fs.lstatSync(path.join(directory, "linked")).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "private contents");
});

async function check(directory, paths) {
  const encoded = encodeFilePathForApi(directory);
  return POST(new NextRequest(`http://localhost/api/files/${encoded}?type=upload-check`, {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ paths }),
  }), { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
}

test("a folder upload writes each file at its path, creating the folders", async () => {
  const { directory } = fixture();
  const paths = ["data/a.csv", "data/sub/b.csv"];
  const response = await upload(directory, "error", ["a.csv", "b.csv"], "rows", paths);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { uploaded: paths, skipped: [], errors: [] });
  assert.equal(fs.readFileSync(path.join(directory, "data", "sub", "b.csv"), "utf8"), "rows");

  const checked = await check(directory, [...paths, "data/new.csv"]);
  assert.deepEqual(await checked.json(), { conflicts: paths, nonReplaceable: [] });
  const skipped = await upload(directory, "skip", ["a.csv", "new.csv"], "again", ["data/a.csv", "data/new.csv"]);
  assert.deepEqual(await skipped.json(), { uploaded: ["data/new.csv"], skipped: ["data/a.csv"], errors: [] });
  assert.equal(fs.readFileSync(path.join(directory, "data", "a.csv"), "utf8"), "rows");
});

test("a folder upload refuses unsafe paths before writing anything", async () => {
  const { directory } = fixture();
  fs.mkdirSync(path.join(directory, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(directory, ".git", "config"), "[core]\n");
  for (const unsafe of [
    "../escape.txt",
    "/abs.txt",
    "data/../../escape.txt",
    ".git/hooks/pre-commit",
    ".git::$INDEX_ALLOCATION/config",
    ".git:$I30:$INDEX_ALLOCATION/hooks/post-commit",
    ".git::$DATA",
  ]) {
    const response = await upload(directory, "overwrite", ["ok.txt", "x.txt"], "x", ["ok.txt", unsafe]);
    assert.equal(response.status, 400, unsafe);
    const checked = await check(directory, [unsafe]);
    assert.equal(checked.status, 400, unsafe);
  }
  // Targeting `.git` via NTFS stream syntax as the upload directory itself is refused too.
  assert.equal((await upload(path.join(directory, ".git::$INDEX_ALLOCATION"), "overwrite", ["config"], "pwned")).status, 403);
  assert.equal(fs.readFileSync(path.join(directory, ".git", "config"), "utf8"), "[core]\n");
  const mismatched = await upload(directory, "error", ["a.txt", "b.txt"], "x", ["a.txt"]);
  assert.equal(mismatched.status, 400);
  assert.deepEqual(fs.readdirSync(directory).sort(), [".git", "important.txt"]);
  assert.equal(fs.existsSync(path.join(base, "escape.txt")), false);
});

test("a folder upload never writes through a link or into a file on its way", async () => {
  const { directory } = fixture();
  const outside = fs.mkdtempSync(path.join(base, "upload-link-outside-"));
  fs.symlinkSync(outside, path.join(directory, "linked"), process.platform === "win32" ? "junction" : "dir");
  const response = await upload(directory, "overwrite", ["x.txt", "y.txt", "z.txt"], "x", ["linked/x.txt", "important.txt/y.txt", "fine/z.txt"]);
  assert.equal(response.status, 207);
  const body = await response.json();
  assert.deepEqual(body.uploaded, ["fine/z.txt"]);
  assert.deepEqual(body.errors, [
    { name: "linked/x.txt", error: "linked is not a folder" },
    { name: "important.txt/y.txt", error: "important.txt is not a folder" },
  ]);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("a name taken after the check fails as already existing, without the server's path", async (t) => {
  const { directory } = fixture();
  const write = fs.promises.writeFile;
  // Another writer (or, on a case-insensitive disk, `A/x` before `a/x`) takes the name first.
  t.mock.method(fs.promises, "writeFile", async (target, ...args) => {
    if (String(target) === path.join(directory, "data", "late.txt")) fs.writeFileSync(target, "theirs");
    return write(target, ...args);
  });
  const response = await upload(directory, "error", ["late.txt"], "mine", ["data/late.txt"]);
  assert.equal(response.status, 207);
  const body = await response.json();
  assert.deepEqual(body.errors, [{ name: "data/late.txt", error: "Already exists" }]);
  assert.doesNotMatch(JSON.stringify(body), new RegExp(directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(fs.readFileSync(path.join(directory, "data", "late.txt"), "utf8"), "theirs");
});

test("on a case-insensitive disk, overwriting never lets one file of the upload replace another", async (t) => {
  const { directory } = fixture();
  if (!fs.existsSync(path.join(directory, "IMPORTANT.txt"))) {
    t.skip("case-sensitive disk: important.txt and IMPORTANT.txt are two files");
    return;
  }
  const encoded = encodeFilePathForApi(directory);
  const form = new FormData();
  form.append("files", new File(["first"], "important.txt"));
  form.append("files", new File(["second"], "IMPORTANT.txt"));
  const response = await POST(new NextRequest(`http://localhost/api/files/${encoded}?type=upload&conflict=overwrite`, {
    method: "POST", headers: { host: "localhost" }, body: form,
  }), { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
  assert.equal(response.status, 207);
  assert.deepEqual(await response.json(), {
    uploaded: ["important.txt"], skipped: [], errors: [{ name: "IMPORTANT.txt", error: "Already exists" }],
  });
  assert.equal(fs.readFileSync(path.join(directory, "important.txt"), "utf8"), "first");
});

test("ensure=1 creates the attachments directory on demand with a self-hiding .gitignore", async () => {
  const { directory } = fixture();
  const attachments = path.join(directory, ".pi-attachments");
  assert.equal(fs.existsSync(attachments), false);
  const response = await upload(attachments, "skip", ["spec.pdf"], true);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { uploaded: ["spec.pdf"], skipped: [], errors: [] });
  // Directory auto-created; the inner .gitignore makes the whole directory —
  // itself included — invisible to git status without touching the repo's own ignore files.
  assert.equal(fs.readFileSync(path.join(attachments, "spec.pdf"), "utf8"), "replacement");
  assert.equal(fs.readFileSync(path.join(attachments, ".gitignore"), "utf8"), "*\n");
});

test("ensure=1 never overwrites an existing .gitignore and stays symlink-safe", async () => {
  const { directory } = fixture();
  const attachments = path.join(directory, ".pi-attachments");
  fs.mkdirSync(attachments);
  fs.writeFileSync(path.join(attachments, ".gitignore"), "*.log\n");
  const response = await upload(attachments, "skip", ["spec.pdf"], true);
  assert.equal(response.status, 200);
  // User-authored ignore rules are never touched (write flag wx).
  assert.equal(fs.readFileSync(path.join(attachments, ".gitignore"), "utf8"), "*.log\n");

  // A directory symlink pointing outside the allowed roots: rejected before
  // anything (upload or the auto-.gitignore) lands outside.
  fs.rmSync(attachments, { recursive: true });
  const outside = fs.mkdtempSync(path.join(base, "outside-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "private contents");
  fs.symlinkSync(outside, attachments, process.platform === "win32" ? "junction" : "dir");
  const escaped = await upload(attachments, "skip", ["spec.pdf"], true);
  assert.equal(escaped.status, 403);
  assert.deepEqual(fs.readdirSync(outside), ["secret.txt"]);
});
