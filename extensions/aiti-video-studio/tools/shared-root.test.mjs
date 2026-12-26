import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SHARED_ROOT_ENV, isSharedOnlyPath, resolveProjectRead, resolveSharedRoot,
} from "../server/shared-root.ts";
import { prepareMediaAssets } from "../server/media.ts";
import {
  deleteProjectAsset, listProjectAssets, readProjectAssetText, replaceProjectAsset,
  resolveProjectAssetRead, trimProjectAsset,
} from "../server/assets.ts";
import {
  getScriptTrust, listProjectScripts, readProjectScript, resolveProjectScript, scriptsTreeHash,
  setScriptTrust, writeProjectScript,
} from "../server/scripts.ts";
import { importProjectBundle, writeProjectBundle } from "../server/bundle.ts";
import { cleanupEnvironment, runEnvironmentSetup } from "../runner/env-setup.mjs";
import { normalizeSharedRoot, resolveRunnerReadPath, resolveRunnerScript } from "../runner/shared-path.mjs";
import { defaultScene } from "../server/scene.ts";

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "vs-shared-"));
  const project = join(root, "zh-CN");
  const shared = join(root, "shared");
  mkdirSync(join(project, "assets"), { recursive: true });
  mkdirSync(join(project, "scripts"), { recursive: true });
  mkdirSync(join(shared, "assets", "raw"), { recursive: true });
  mkdirSync(join(shared, "scripts"), { recursive: true });
  return { root, project, shared };
}

function withEnv(value, fn) {
  const prev = process.env[SHARED_ROOT_ENV];
  if (value === undefined) delete process.env[SHARED_ROOT_ENV];
  else process.env[SHARED_ROOT_ENV] = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env[SHARED_ROOT_ENV];
    else process.env[SHARED_ROOT_ENV] = prev;
  }
}

test("shared root discovery: sibling shared/, project.json override, env override", () => {
  const ws = workspace();
  try {
    assert.equal(resolveSharedRoot(ws.project), realpathSync(ws.shared));
    // a sibling named shared/ that is itself a project (has scene.json) is not a shared root
    const other = mkdtempSync(join(tmpdir(), "vs-shared-solo-"));
    mkdirSync(join(other, "zh-CN"), { recursive: true });
    mkdirSync(join(other, "shared"), { recursive: true });
    writeFileSync(join(other, "shared", "scene.json"), "{}");
    assert.equal(resolveSharedRoot(join(other, "zh-CN")), null);
    rmSync(other, { recursive: true, force: true });

    // explicit project.json override
    const extra = join(ws.root, "shared-two");
    mkdirSync(extra, { recursive: true });
    writeFileSync(join(ws.project, "project.json"), JSON.stringify({ version: 1, sharedRoot: "../shared-two" }));
    assert.equal(resolveSharedRoot(ws.project), realpathSync(extra));
    rmSync(join(ws.project, "project.json"));

    // env override wins
    withEnv(extra, () => {
      assert.equal(resolveSharedRoot(ws.project), realpathSync(extra));
    });
  } finally { rmSync(ws.root, { recursive: true, force: true }); }
});

test("resolveProjectRead falls back to shared, prefers the project override, rejects traversal/symlinks", () => {
  const ws = workspace();
  try {
    writeFileSync(join(ws.shared, "assets", "raw", "clip.mp4"), "shared");
    const hit = resolveProjectRead(ws.project, "assets/raw/clip.mp4", { subdir: "assets" });
    assert.ok(hit);
    assert.equal(hit.shared, true);
    assert.equal(readFileSync(hit.abs, "utf8"), "shared");
    assert.equal(isSharedOnlyPath(ws.project, "assets/raw/clip.mp4"), true);

    // project override wins
    mkdirSync(join(ws.project, "assets", "raw"), { recursive: true });
    writeFileSync(join(ws.project, "assets", "raw", "clip.mp4"), "local");
    const local = resolveProjectRead(ws.project, "assets/raw/clip.mp4", { subdir: "assets" });
    assert.equal(local.shared, false);
    assert.equal(readFileSync(local.abs, "utf8"), "local");
    assert.equal(isSharedOnlyPath(ws.project, "assets/raw/clip.mp4"), false);

    // traversal / absolute / wrong subdir rejected
    assert.equal(resolveProjectRead(ws.project, "assets/../assets/raw/clip.mp4", { subdir: "assets" }), null);
    assert.equal(resolveProjectRead(ws.project, "/etc/passwd"), null);
    assert.equal(resolveProjectRead(ws.project, "scripts/../assets/raw/clip.mp4", { subdir: "assets" }), null);
    assert.equal(resolveProjectRead(ws.project, "scripts/lib.mjs", { subdir: "assets" }), null);

    // symlink inside shared root is refused
    const outside = join(ws.root, "outside.mp4");
    writeFileSync(outside, "x");
    symlinkSync(outside, join(ws.shared, "assets", "raw", "link.mp4"));
    assert.equal(resolveProjectRead(ws.project, "assets/raw/link.mp4", { subdir: "assets" }), null);
  } finally { rmSync(ws.root, { recursive: true, force: true }); }
});

test("media prepass reads shared assets without copying and honors project overrides", async () => {
  const ws = workspace();
  try {
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    writeFileSync(join(ws.shared, "assets", "raw", "cover.png"), png);
    const run = join(ws.root, "run");
    mkdirSync(run, { recursive: true });
    const scene = defaultScene("media");
    scene.target.viewport = { width: 320, height: 240, deviceScaleFactor: 1 };
    scene.steps = [{ action: "media", kind: "image", src: "assets/raw/cover.png", durationMs: 500, fit: "contain" }];
    const assets = await prepareMediaAssets(scene, ws.project, run);
    assert.equal(assets.length, 1);
    assert.equal(assets[0].file, join(ws.shared, "assets", "raw", "cover.png"));
    assert.equal(assets[0].remote, false);

    mkdirSync(join(ws.project, "assets", "raw"), { recursive: true });
    writeFileSync(join(ws.project, "assets", "raw", "cover.png"), png);
    const run2 = join(ws.root, "run2");
    mkdirSync(run2, { recursive: true });
    const assets2 = await prepareMediaAssets(scene, ws.project, run2);
    assert.equal(assets2[0].file, join(ws.project, "assets", "raw", "cover.png"));
  } finally { rmSync(ws.root, { recursive: true, force: true }); }
});

test("assets workbench lists shared assets read-only and rejects writes to them", async () => {
  const ws = workspace();
  try {
    writeFileSync(join(ws.shared, "assets", "raw", "clip.mp4"), "shared-bytes");
    writeFileSync(join(ws.shared, "assets", "subs.srt"), "1\n00:00:00,000 --> 00:00:01,000\nhi\n");
    const scene = { steps: [{ action: "media", kind: "video", src: "assets/raw/clip.mp4" }] };
    const rows = listProjectAssets(ws.project, scene);
    const clip = rows.find((r) => r.path === "assets/raw/clip.mp4");
    const subs = rows.find((r) => r.path === "assets/subs.srt");
    assert.ok(clip && subs);
    assert.equal(clip.readOnly, true);
    assert.equal(subs.readOnly, true);
    assert.equal(clip.kind, "video");
    assert.deepEqual(clip.usage, [0]);
    assert.equal(resolveProjectAssetRead(ws.project, "assets/raw/clip.mp4"), join(ws.shared, "assets", "raw", "clip.mp4"));
    assert.equal(readProjectAssetText(ws.project, "assets/subs.srt").includes("-->"), true);

    assert.throws(() => replaceProjectAsset(ws.project, "assets/raw/clip.mp4", Buffer.alloc(4)), /read-only shared root/);
    await assert.rejects(() => deleteProjectAsset(ws.project, "assets/raw/clip.mp4"), /read-only shared root/);
    await assert.rejects(() => trimProjectAsset(ws.project, "assets/raw/clip.mp4", 0, 100), /read-only shared root/);
    assert.equal(existsSync(join(ws.shared, "assets", "raw", "clip.mp4")), true);

    // project override hides the shared row and stays writable
    mkdirSync(join(ws.project, "assets", "raw"), { recursive: true });
    writeFileSync(join(ws.project, "assets", "raw", "clip.mp4"), "local");
    const rows2 = listProjectAssets(ws.project, scene);
    const local = rows2.find((r) => r.path === "assets/raw/clip.mp4");
    assert.equal(local.readOnly, undefined);
    assert.ok(rows2.filter((r) => r.path === "assets/raw/clip.mp4").length === 1);
  } finally { rmSync(ws.root, { recursive: true, force: true }); }
});

test("shared scripts resolve, are covered by the trust hash, and are read-only", () => {
  const ws = workspace();
  try {
    writeFileSync(join(ws.shared, "scripts", "lib.mjs"), "export async function run() {}\n");
    const resolved = resolveProjectScript(ws.project, "scripts/lib.mjs");
    assert.equal(resolved, join(ws.shared, "scripts", "lib.mjs"));
    const list = listProjectScripts(ws.project);
    assert.deepEqual(list.map((s) => ({ path: s.path, readOnly: !!s.readOnly })), [{ path: "scripts/lib.mjs", readOnly: true }]);
    const read = readProjectScript(ws.project, "scripts/lib.mjs");
    assert.equal(read.readOnly, true);
    assert.match(read.content, /export async function run/);

    // trust hash covers shared scripts: editing the shared file invalidates trust
    const hash = scriptsTreeHash(ws.project);
    setScriptTrust(ws.project, true);
    assert.equal(getScriptTrust(ws.project).trusted, true);
    writeFileSync(join(ws.shared, "scripts", "lib.mjs"), "export async function run() { return 1; }\n");
    const changed = getScriptTrust(ws.project);
    assert.equal(changed.trusted, false);
    assert.equal(changed.changed, true);
    assert.notEqual(changed.currentHash, hash);

    assert.throws(() => writeProjectScript(ws.project, "scripts/lib.mjs", "export const x = 1;\n"), /read-only shared root/);

    // local override wins and becomes editable
    writeFileSync(join(ws.project, "scripts", "lib.mjs"), "export async function run() { return 2; }\n");
    assert.equal(resolveProjectScript(ws.project, "scripts/lib.mjs"), join(ws.project, "scripts", "lib.mjs"));
    assert.equal(listProjectScripts(ws.project).filter((s) => s.path === "scripts/lib.mjs").length, 1);
    assert.equal(listProjectScripts(ws.project)[0].readOnly, undefined);
    assert.notEqual(scriptsTreeHash(ws.project), hash);
  } finally { rmSync(ws.root, { recursive: true, force: true }); }
});

test("runner helpers resolve shared scripts and reads", () => {
  const ws = workspace();
  try {
    writeFileSync(join(ws.shared, "scripts", "lib.mjs"), "export const x = 1;\n");
    writeFileSync(join(ws.shared, "assets", "raw", "clip.mp4"), "shared");
    const shared = normalizeSharedRoot(ws.shared);
    assert.equal(shared, realpathSync(ws.shared));
    assert.equal(resolveRunnerScript(ws.project, "scripts/lib.mjs", shared), join(ws.shared, "scripts", "lib.mjs"));
    assert.throws(() => resolveRunnerScript(ws.project, "scripts/missing.mjs", shared), /script not found/);
    assert.throws(() => resolveRunnerScript(ws.project, "../escape.mjs", shared), /escapes|not found/);
    const hit = resolveRunnerReadPath(ws.project, shared, "assets/raw/clip.mp4");
    assert.equal(hit.shared, true);
    assert.equal(normalizeSharedRoot(undefined), null);
  } finally { rmSync(ws.root, { recursive: true, force: true }); }
});

test("bundle export merges shared files and import materializes them", async () => {
  const ws = workspace();
  try {
    writeFileSync(join(ws.shared, "assets", "raw", "clip.mp4"), "shared");
    writeFileSync(join(ws.shared, "scripts", "lib.mjs"), "export const shared = 1;\n");
    writeFileSync(join(ws.project, "scene.json"), JSON.stringify(defaultScene("Shared bundle")), "utf8");
    // project-local override wins over shared
    writeFileSync(join(ws.project, "assets", "override.txt"), "local");
    writeFileSync(join(ws.shared, "assets", "override.txt"), "shared");
    const zip = await writeProjectBundle(ws.project, join(ws.root, "cache"), "bundle-shared");
    const destRoot = join(ws.root, "dest");
    mkdirSync(destRoot, { recursive: true });
    const imported = await importProjectBundle(destRoot, zip, "Imported");
    assert.equal(readFileSync(join(imported.dir, "assets", "raw", "clip.mp4"), "utf8"), "shared");
    assert.match(readFileSync(join(imported.dir, "scripts", "lib.mjs"), "utf8"), /shared = 1/);
    assert.equal(readFileSync(join(imported.dir, "assets", "override.txt"), "utf8"), "local");
  } finally { rmSync(ws.root, { recursive: true, force: true }); }
});

test("setup.launch node program, envFile and shared env var resolve from the shared root", async () => {
  const ws = workspace();
  try {
    writeFileSync(join(ws.shared, ".env"), "FOO=from-shared\n");
    writeFileSync(
      join(ws.shared, "hello.mjs"),
      "import { writeFileSync } from \"node:fs\";\nwriteFileSync(process.argv[2], `${process.env.FOO || \"missing\"}:${process.env.AITI_VIDEO_STUDIO_SHARED_ROOT ? \"env\" : \"noenv\"}`);\n",
    );
    const runDir = join(ws.root, "run");
    mkdirSync(runDir, { recursive: true });
    const marker = join(runDir, "marker.txt");
    const setup = { launch: [{ name: "demo", type: "node", request: "launch", program: "hello.mjs", args: [marker], cwd: "${projectDir}", envFile: ".env" }] };
    const job = { projectDir: ws.project, runDir, sharedRoot: ws.shared };
    const handles = await runEnvironmentSetup(setup, job, { emit: () => {}, mode: "record" });
    const deadline = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    await cleanupEnvironment(handles, { emit: () => {}, quiet: true });
    assert.equal(existsSync(marker), true, "shared program did not run");
    assert.equal(readFileSync(marker, "utf8"), "from-shared:env");
  } finally { rmSync(ws.root, { recursive: true, force: true }); }
});
