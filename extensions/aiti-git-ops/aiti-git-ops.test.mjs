/**
 * aiti-git-ops · 引擎全链路测试（方案 §8：M1 验收面 + 深审回归面）
 *
 * 临时 fixture 仓上直调扩展 server.api（aiti-custom-agent 范式），覆盖：
 * refs/log、checkout 预检（dirty∩affected 409 / HEAD 同点豁免 / 非冲突脏文件放行）、
 * stash-then-switch、注入与路径穿越拒绝、unicode 分支/tag、**异常文件名全形态**
 * （中文/空格/双引号/换行/箭头/目录——Windows 非法字符做平台守卫）、
 * plan 断点、stash 部分暂存/提取（-z 路径）、discard（暂存丢弃/嵌套去重/隔离区）、
 * log 分页（--graph 无 --skip 语义）、stash push 错误透传、审计 jsonl。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const { default: ext } = await import("./index.ts");
const { parseStatusZ, parseRemoteV, redactUrl, toGitPath } = await import("./git-engine.ts");

const WIN = process.platform === "win32"; // Windows 文件名禁 \n 与 " 与 >——异常名套件降子集
const tmp = mkdtempSync(join(tmpdir(), "git-ops-"));
const repo = join(tmp, "repo");
mkdirSync(repo, { recursive: true });
const configDir = join(tmp, "ext", "config");
mkdirSync(configDir, { recursive: true });

const NL_FILE = WIN ? "nl-file.txt" : "new\nline.txt"; // 换行文件名（win 无此形态）
const Q_FILE = WIN ? "quote-file.txt" : 'quo"te.txt'; // 双引号文件名
const ARROW_FILE = WIN ? "arrow-b.txt" : "a -> b.txt"; // 含 " -> "（v1 行解析会被误切）
const CN_DIR = "中文书";
const CN_FILE = CN_DIR + "/文件.txt";
const SP_FILE = "sp ace.txt";
const WEIRD = [NL_FILE, Q_FILE, ARROW_FILE, CN_FILE, SP_FILE];

const git = (args, opts = {}) => execFileSync("git", args, { cwd: repo, encoding: "utf8", ...opts });
const write = (rel, content) => writeFileSync(join(repo, rel), content);

// fixture：main 一提交（普通 + 异常名全集）
// 注：git init -b 需 git≥2.28（Apple Git 2.24 无）——用 symbolic-ref 设 unborn 分支名全版本兼容
git(["init"]);
git(["symbolic-ref", "HEAD", "refs/heads/main"]);
git(["config", "user.email", "t@t.local"]);
git(["config", "user.name", "t"]);
write("a.txt", "A1\n");
write("b.txt", "B1\n");
write("y.txt", "Y1\n");
mkdirSync(join(repo, CN_DIR), { recursive: true });
write(CN_FILE, "中1\n");
write(ARROW_FILE, "arrow1\n");
write(Q_FILE, "q1\n");
write(SP_FILE, "s1\n");
write(NL_FILE, "n1\n");
git(["add", "-A"]);
git(["commit", "-m", "init"]);

await ext.server.startup({ id: "aiti-git-ops", dir: repo, configDir });

async function call(segs, body) {
  const res = await ext.server.api(new Request("http://local/" + segs.join("/"), {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  }), { path: segs, method: "POST", searchParams: new URLSearchParams() });
  return { status: res.status, body: res.body ? await res.json() : null };
}

test("parseStatusZ 单元：rename TO/FROM 顺序、NUL 记录、未跟踪目录", () => {
  const entries = parseStatusZ(" M a.txt\0R  new.txt\0old.txt\0?? dir/\0");
  assert.deepEqual(entries, [
    { xy: " M", path: "a.txt" },
    { xy: "R ", path: "new.txt" }, // -z 下 TO 在前，FROM token 被正确消费
    { xy: "??", path: "dir/" },
  ]);
});

test("refs：当前分支/分支列表/脏文件数", async () => {
  const r = await call(["git", "refs"], { cwd: repo });
  assert.equal(r.status, 200);
  assert.equal(r.body.current, "main");
  assert.ok(r.body.branches.includes("main"));
  assert.equal(r.body.dirtyCount, 0);
});

test("branch-create：from=HEAD 建并检出预检豁免（脏文件不阻断）", async () => {
  write("a.txt", "A2\n"); // 脏 a.txt
  const r = await call(["git", "branch-create"], { cwd: repo, name: "dev" });
  assert.equal(r.status, 200);
  assert.equal(git(["symbolic-ref", "--short", "HEAD"]).trim(), "dev");
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "A2\n"); // 同 commit 检出不改文件
});

test("checkout 预检：dirty∩affected → 409（异常文件名原样回传）", async () => {
  write(CN_FILE, "中2\n");
  write(NL_FILE, "n2\n");
  git(["add", "-A"]);
  git(["commit", "-m", "dev change weird files"]); // dev 改了 CN_FILE 与 NL_FILE
  write(CN_FILE, "中3\n");
  write(NL_FILE, "n3\n");
  write("b.txt", "B1-dirty\n"); // 非冲突脏文件不进清单
  const r = await call(["git", "checkout"], { cwd: repo, ref: "main" });
  assert.equal(r.status, 409);
  assert.equal(r.body.conflict, true);
  assert.deepEqual([...r.body.files].sort(), [CN_FILE, NL_FILE].sort());
});

test("checkout：非冲突脏文件放行（dirty ≠ 不能切）", async () => {
  git(["checkout", "--", CN_FILE, NL_FILE]); // 恢复为 dev 提交内容
  const r = await call(["git", "checkout"], { cwd: repo, ref: "main" });
  assert.equal(r.status, 200);
  assert.equal(git(["symbolic-ref", "--short", "HEAD"]).trim(), "main");
});

test("checkout：stash-then-switch 冲突路径打通 + stash 往返", async () => {
  write("a.txt", "A-main-dirty\n");
  const r = await call(["git", "checkout"], { cwd: repo, ref: "dev", mode: "stash-then-switch" });
  assert.equal(r.status, 200);
  assert.equal(git(["symbolic-ref", "--short", "HEAD"]).trim(), "dev");
  const list = await call(["git", "stash", "list"], { cwd: repo });
  assert.equal(list.body.items.length, 1);
  // pop 干净应用须回到 stash 基底分支（main）——dev 上 a.txt 内容不同会冲突
  assert.equal((await call(["git", "checkout"], { cwd: repo, ref: "main" })).status, 200);
  const apply = await call(["git", "stash", "apply"], { cwd: repo, index: 0, pop: true });
  assert.equal(apply.status, 200);
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "A-main-dirty\n");
});

test("ref/分支名注入与白名单拒绝", async () => {
  assert.equal((await call(["git", "checkout"], { cwd: repo, ref: "--upload-pack=evil" })).status, 400);
  assert.equal((await call(["git", "branch-create"], { cwd: repo, name: "--exec=rm -rf" })).status, 400);
  assert.equal((await call(["git", "branch-create"], { cwd: repo, name: "a b;c" })).status, 400);
  assert.equal((await call(["git", "checkout"], { cwd: repo, ref: "no-such-branch" })).status, 404);
});

test("unicode 分支与 tag（合法 ref 放行）", async () => {
  const r = await call(["git", "branch-create"], { cwd: repo, name: "分支-甲" });
  assert.equal(r.status, 200);
  assert.equal(git(["symbolic-ref", "--short", "HEAD"]).trim(), "分支-甲");
  assert.equal((await call(["git", "checkout"], { cwd: repo, ref: "main" })).status, 200);
  const refs = await call(["git", "refs"], { cwd: repo });
  assert.ok(refs.body.branches.includes("分支-甲"));
  assert.equal((await call(["git", "tag-create"], { cwd: repo, name: "标签-壹", annotate: true, message: "中文注解" })).status, 200);
  const tags = await call(["git", "tags"], { cwd: repo });
  const t = tags.body.tags.find((x) => x.name === "标签-壹");
  assert.ok(t && t.type === "tag");
});

test("路径穿越拒绝", async () => {
  const r = await call(["git", "stage"], { cwd: repo, paths: ["../../etc/passwd"] });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /越界|outside/);
});

test("stage/commit 往返 + log", async () => {
  write("a.txt", "A-dev-final\n");
  assert.equal((await call(["git", "stage"], { cwd: repo, paths: ["a.txt"] })).status, 200);
  const c = await call(["git", "commit"], { cwd: repo, message: "final a" });
  assert.equal(c.status, 200);
  assert.match(c.body.sha, /^[0-9a-f]{40}$/);
  const log = await call(["git", "log"], { cwd: repo, cursor: 0 });
  assert.ok(log.body.lines.some((l) => l.includes("final a")));
  assert.equal(log.body.nextCursor, null);
});

test("plan/execute：失败断点（第 2 组非法文件停，第 1 组已提交）", async () => {
  const before = git(["rev-parse", "HEAD"]).trim();
  write("p1.txt", "P1\n");
  write("p2.txt", "P2\n");
  const r = await call(["git", "plan", "execute"], {
    cwd: repo,
    groups: [
      { files: ["p1.txt"], message: "plan g1" },
      { files: ["nonexistent-file.txt"], message: "plan g2" },
    ],
  });
  assert.equal(r.body.ok, false);
  assert.equal(r.body.failedGroup, 1);
  assert.equal(r.body.completed, 1);
  assert.notEqual(git(["rev-parse", "HEAD"]).trim(), before);
  assert.ok(git(["log", "--name-only", "-1"]).includes("p1.txt"));

  const rb = await call(["git", "plan", "rollback"], { cwd: repo, baseHEAD: before });
  assert.equal(rb.status, 200);
  assert.equal(git(["rev-parse", "HEAD"]).trim(), before);
  assert.equal(existsSync(join(repo, "p1.txt")), true); // --mixed 保留工作区
});

test("stash 部分暂存（-z 路径：只存勾选文件，未勾选留工作区）", async () => {
  write("x.txt", "X\n");
  write("y.txt", "Y2\n");
  const r = await call(["git", "stash", "push"], { cwd: repo, message: "partial 中文", includeUntracked: true, paths: ["x.txt"] });
  assert.equal(r.status, 200);
  assert.equal(existsSync(join(repo, "x.txt")), false); // 勾选的未跟踪文件已入 stash
  assert.equal(readFileSync(join(repo, "y.txt"), "utf8"), "Y2\n"); // 未勾选留在工作区
});

test("stash list：unicode 消息与字段齐整", async () => {
  const list = await call(["git", "stash", "list"], { cwd: repo });
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.match(list.body.items[0].message, /partial 中文/);
  assert.match(list.body.items[0].sha, /^[0-9a-f]{40}$/);
  assert.ok(list.body.items[0].date.length > 10);
});

test("stash 部分提取（条目保留）", async () => {
  const r = await call(["git", "stash", "apply"], { cwd: repo, index: 0, paths: ["x.txt"] });
  assert.equal(r.status, 200);
  assert.equal(readFileSync(join(repo, "x.txt"), "utf8"), "X\n");
  const list = await call(["git", "stash", "list"], { cwd: repo });
  assert.equal(list.body.items.length, 1); // 提取不 drop
});

test("stash drop 返回 sha（gc 前可找回）", async () => {
  const r = await call(["git", "stash", "drop"], { cwd: repo, index: 0 });
  assert.equal(r.status, 200);
  assert.match(r.body.sha, /^[0-9a-f]{7,40}$/);
});

test("refs.dirtyFiles + stash/files（部分暂存/提取数据面）", async () => {
  write("df1.txt", "D1\n");
  write(CN_FILE, "中-df\n");
  mkdirSync(join(repo, "dfdir"), { recursive: true });
  writeFileSync(join(repo, "dfdir", "u.txt"), "U\n");
  const refs = await call(["git", "refs"], { cwd: repo });
  assert.equal(refs.status, 200);
  const paths = refs.body.dirtyFiles.map((f) => f.path);
  assert.ok(paths.includes("df1.txt"));
  assert.ok(paths.includes(CN_FILE), "中文路径 -z 原样");
  assert.ok(paths.includes("dfdir/u.txt")); // -uall: untracked dirs expand into files (UI rows are files)
  // 建 stash 带 untracked → stash/files 应分别给出 tracked/untracked 清单
  assert.equal((await call(["git", "stash", "push"], { cwd: repo, message: "files-probe", includeUntracked: true, paths: ["df1.txt", "dfdir"] })).status, 200);
  const sf = await call(["git", "stash", "files"], { cwd: repo, index: 0 });
  assert.equal(sf.status, 200);
  // df1.txt 与 dfdir 均为未跟踪（-u 路径进第三父）。fixture 有前序测试残留，用包含性断言
  assert.ok(sf.body.untracked.includes("df1.txt"));
  assert.ok(sf.body.untracked.includes("dfdir/u.txt"));
  assert.ok(!sf.body.untracked.includes(CN_FILE));
  assert.equal((await call(["git", "stash", "drop"], { cwd: repo, index: 0 })).status, 200);
  git(["checkout", "--", CN_FILE]);
});

test("stash push 失败透传（pathspec 不匹配不再假 ok）", async () => {
  const r = await call(["git", "stash", "push"], { cwd: repo, paths: ["nonexistent-xyz.txt"] });
  assert.ok(r.status >= 400, "期望错误态，实际 " + r.status);
  assert.equal(r.body.ok, false);
});

test("discard：暂存中的新文件连 index 一起丢", async () => {
  write("u1.txt", "U\n");
  git(["add", "u1.txt"]); // staged new
  const r = await call(["git", "discard"], { cwd: repo, paths: ["u1.txt"] });
  assert.equal(r.status, 200);
  assert.equal(existsSync(join(repo, "u1.txt")), false);
  // fixture 有其他测试遗留的脏文件，只断言 u1 彻底消失（工作区+index）
  assert.equal(git(["status", "--porcelain"]).includes("u1.txt"), false);
});

test("discard：untracked 嵌套去重 + 目录整树隔离（可找回）", async () => {
  mkdirSync(join(repo, "nd", "子目录"), { recursive: true });
  writeFileSync(join(repo, "nd", "f.txt"), "N\n");
  writeFileSync(join(repo, "nd", "子目录", "g.txt"), "G\n");
  const r = await call(["git", "discard"], { cwd: repo, paths: ["nd", "nd/f.txt"] }); // 嵌套选择去重
  assert.equal(r.status, 200);
  assert.equal(r.body.quarantined.length, 1); // 只搬一次（nd 整树）
  assert.equal(existsSync(join(repo, "nd")), false);
  assert.equal(existsSync(join(r.body.quarantined[0], "子目录", "g.txt")), true);
});

test("discard：rename 后新路径 + 异常文件名内容复原", async () => {
  git(["mv", SP_FILE, "sp2 ace.txt"]);
  git(["commit", "-m", "rename sp"]);
  write("sp2 ace.txt", "s2-dirty\n");
  write(ARROW_FILE, "arrow2-dirty\n");
  const r = await call(["git", "discard"], { cwd: repo, paths: ["sp2 ace.txt", ARROW_FILE] });
  assert.equal(r.status, 200);
  assert.equal(readFileSync(join(repo, "sp2 ace.txt"), "utf8"), "s1\n");
  assert.equal(readFileSync(join(repo, ARROW_FILE), "utf8"), "arrow1\n");
});

test("toGitPath：win32 归一为 /，POSIX 保留字面反斜杠", () => {
  assert.equal(toGitPath("a\\b\\c.ts", "win32"), "a/b/c.ts");
  assert.equal(toGitPath("a\\b", "linux"), "a\\b"); // on POSIX a backslash is a legal filename char
});

test("discard：已跟踪嵌套文件的修改只恢复内容，不删文件（win32 分隔符回归）", async () => {
  mkdirSync(join(repo, "nested"), { recursive: true });
  writeFileSync(join(repo, "nested", "tracked.txt"), "base\n");
  git(["add", "nested/tracked.txt"]);
  git(["commit", "-m", "add nested tracked"]);
  writeFileSync(join(repo, "nested", "tracked.txt"), "dirty\n");
  const r = await call(["git", "discard"], { cwd: repo, paths: ["nested/tracked.txt"] });
  assert.equal(r.status, 200);
  assert.equal(existsSync(join(repo, "nested", "tracked.txt")), true);
  assert.equal(readFileSync(join(repo, "nested", "tracked.txt"), "utf8"), "base\n");
});

test("branch-delete：-d 安全删（未合并拒绝 / 合并后可删）", async () => {
  git(["checkout", "main"]);
  assert.equal((await call(["git", "branch-create"], { cwd: repo, name: "tmp" })).status, 200);
  write("tmpfile.txt", "T\n");
  git(["add", "-A"]);
  git(["commit", "-m", "tmp ahead"]);
  const failR = await call(["git", "branch-delete"], { cwd: repo, name: "tmp" });
  assert.equal(failR.status, 500);
  assert.match(failR.body.error, /删除失败/);
  git(["checkout", "main"]);
  git(["merge", "tmp"]);
  assert.equal((await call(["git", "branch-delete"], { cwd: repo, name: "tmp" })).status, 200);
});

test("log 分页：--graph 无 --skip 语义下翻页完整（55 空提交）", async () => {
  for (let i = 1; i <= 55; i++) {
    git(["commit", "--allow-empty", "-m", "c" + String(i).padStart(2, "0")]);
  }
  const total = Number(git(["rev-list", "--count", "HEAD"]).trim());
  const p1 = await call(["git", "log"], { cwd: repo, cursor: 0 });
  assert.equal(p1.status, 200);
  assert.equal(p1.body.lines.length, 50);
  assert.equal(p1.body.nextCursor, 50);
  assert.ok(p1.body.lines.some((l) => l.includes("c55"))); // date-order 最新在前
  const p2 = await call(["git", "log"], { cwd: repo, cursor: 50 });
  assert.equal(p2.body.lines.length, total - 50);
  assert.equal(p2.body.nextCursor, null);
  assert.ok(p2.body.lines.some((l) => l.includes("c01"))); // 最老一页包含最早提交
  const tail = await call(["git", "log"], { cwd: repo, cursor: total + 100 });
  assert.equal(tail.body.lines.length, 0); // 越界空页不炸
});

test("log: decorate always on + ref filter (graph view branch filter, borrow plan 2.1)", async () => {
  git(["checkout", "-b", "graphview-x"]);
  git(["commit", "--allow-empty", "-m", "gvx-1"]);
  git(["commit", "--allow-empty", "-m", "gvx-2"]);
  const r = await call(["git", "log"], { cwd: repo, ref: "graphview-x" });
  assert.equal(r.status, 200);
  const tip = r.body.lines.find((l) => l.includes("gvx-2"));
  assert.ok(/\(HEAD -> graphview-x\)/.test(tip)); // --decorate=short badge inline
  assert.ok(r.body.lines.some((l) => l.includes("gvx-1")));
  const back = await call(["git", "log"], { cwd: repo, ref: "main", cursor: 0 });
  assert.equal(back.status, 200);
  assert.ok(!back.body.lines.some((l) => l.includes("gvx-2"))); // main view excludes branch-only commits
  assert.ok(back.body.lines.some((l) => l.includes("c55"))); // shared history still visible
  const bad = await call(["git", "log"], { cwd: repo, ref: "-U executing" });
  assert.equal(bad.status, 400); // same assertSafeRef gate as checkout
  git(["checkout", "main"]);
});

test("审计 jsonl 已写入（state 分层路径）", async () => {
  const auditPath = join(tmp, "ext", "config", "state", "aiti-git-ops", "git-ops.jsonl");
  assert.equal(existsSync(auditPath), true);
  const lines = readFileSync(auditPath, "utf8").trim().split("\n");
  assert.ok(lines.length >= 5);
  for (const l of lines) {
    const e = JSON.parse(l);
    assert.ok(e.ts && e.cmd);
  }
});

test("非 git 目录 / 非法 cwd 结构化错误", async () => {
  const notRepo = mkdtempSync(join(tmpdir(), "git-ops-norepo-"));
  const r = await call(["git", "refs"], { cwd: notRepo });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /不是 git 仓库/);
  const rel = await call(["git", "refs"], { cwd: "relative/path" });
  assert.equal(rel.status, 400);
});

test("refs.head：plan baseHEAD 数据面", async () => {
  const r = await call(["git", "refs"], { cwd: repo });
  assert.equal(r.status, 200);
  assert.match(r.body.head, /^[0-9a-f]{40}$/);
  assert.equal(r.body.head, git(["rev-parse", "HEAD"]).trim());
});

// ── commit 详情卡（docs/aiti-git-ops-commit-card-plan.md）：commit-show / commit-diff / cherry-pick ──

test("commit-show：普通 commit 元信息 + 文件清单（状态/增删行数，异常文件名原样）", async () => {
  write(CN_FILE, "中1\n中2\n中3\n");
  write("new-shown.txt", "N1\nN2\n");
  git(["add", "-A"]);
  git(["commit", "-m", "show-me: 元信息与清单"]);
  const r = await call(["git", "commit-show"], { cwd: repo, sha: "HEAD" });
  assert.equal(r.status, 200);
  assert.match(r.body.sha, /^[0-9a-f]{40}$/);
  assert.equal(r.body.subject, "show-me: 元信息与清单");
  assert.equal(r.body.author, "t");
  assert.equal(r.body.merge, false);
  assert.equal(r.body.parents.length, 1);
  const cn = r.body.files.find((f) => f.path === CN_FILE);
  assert.equal(cn.status, "M");
  assert.equal(cn.additions, 2); // 中1 → 中1/中2/中3 净 +2
  const nf = r.body.files.find((f) => f.path === "new-shown.txt");
  assert.equal(nf.status, "A");
  assert.deepEqual([nf.additions, nf.deletions], [2, 0]);
  assert.equal(r.body.additions, 4);
  // 短 sha 也可作 ref（图谱行即短 sha）
  const short = await call(["git", "commit-show"], { cwd: repo, sha: r.body.sha.slice(0, 7) });
  assert.equal(short.status, 200);
  assert.equal(short.body.sha, r.body.sha);
});

test("commit-show：rename（-z token 序钉死：old 在前 new 在后）", async () => {
  write("r1.txt", "R\n");
  git(["add", "-A"]);
  git(["commit", "-m", "rename-src"]);
  git(["mv", "r1.txt", "r2 后.txt"]);
  git(["commit", "-m", "rename-dst"]);
  const r = await call(["git", "commit-show"], { cwd: repo, sha: "HEAD" });
  assert.equal(r.status, 200);
  assert.equal(r.body.files.length, 1);
  assert.equal(r.body.files[0].path, "r2 后.txt");
  assert.equal(r.body.files[0].oldPath, "r1.txt");
  assert.equal(r.body.files[0].status, "R");
  assert.deepEqual([r.body.files[0].additions, r.body.files[0].deletions], [0, 0]);
});

test("commit-show：root commit 对空树（全文件 status=A）+ merge 取第一父 diff", async () => {
  const root = git(["rev-list", "--max-parents=0", "HEAD"]).trim().split("\n")[0];
  const rr = await call(["git", "commit-show"], { cwd: repo, sha: root });
  assert.equal(rr.status, 200);
  assert.ok(rr.body.files.some((f) => f.path === "a.txt" && f.status === "A"));
  // merge：side 分支加 side-cp.txt，主干加 main-cp.txt，--no-ff 合并 → 详情只含 main-cp.txt
  git(["checkout", "-b", "show-side"]);
  write("side-cp.txt", "S\n");
  git(["add", "-A"]);
  git(["commit", "-m", "side commit"]);
  git(["checkout", "main"]);
  write("main-cp.txt", "M\n");
  git(["add", "-A"]);
  git(["commit", "-m", "main commit"]);
  git(["merge", "--no-ff", "show-side", "-m", "merge show-side"]);
  const mr = await call(["git", "commit-show"], { cwd: repo, sha: "HEAD" });
  assert.equal(mr.status, 200);
  assert.equal(mr.body.merge, true);
  assert.equal(mr.body.parents.length, 2);
  // 第一父 diff = 相对 main 前一点（已含 main-cp.txt）的净变化 = 被并入的 side-cp.txt（GitHub 同语义）
  assert.deepEqual(mr.body.files.map((f) => f.path), ["side-cp.txt"]);
});

test("commit-diff：单文件 patch + rename 双路径", async () => {
  const sha = git(["rev-parse", "HEAD~1"]).trim(); // main commit
  const r = await call(["git", "commit-diff"], { cwd: repo, sha, paths: ["main-cp.txt"] });
  assert.equal(r.status, 200);
  assert.equal(r.body.truncated, false);
  assert.ok(r.body.patch.includes("+M\n"));
  assert.ok(r.body.patch.startsWith("diff --git"));
  // rename commit：传 [新, 旧] 双路径（首父链 merge→main→rename-dst→rename-src，HEAD~2=rename-dst）
  const rsha = git(["rev-parse", "HEAD~2"]).trim(); // rename-dst
  const rr = await call(["git", "commit-diff"], { cwd: repo, sha: rsha, paths: ["r2 后.txt", "r1.txt"] });
  assert.equal(rr.status, 200);
  assert.ok(rr.body.patch.includes("rename from"));
  assert.ok(rr.body.patch.includes("r1.txt"));
  // 路径越界拒绝
  const bad = await call(["git", "commit-diff"], { cwd: repo, sha, paths: ["../../etc/passwd"] });
  assert.equal(bad.status, 400);
});

test("commit-diff：大 diff 行边界截断 + truncated 标志", async () => {
  const big = Array.from({ length: 40_000 }, (_, i) => `line-${String(i).padStart(5, "0")}\n`).join("");
  write("big-diff.txt", big);
  git(["add", "-A"]);
  git(["commit", "-m", "big diff"]);
  const r = await call(["git", "commit-diff"], { cwd: repo, sha: "HEAD", paths: ["big-diff.txt"] });
  assert.equal(r.status, 200);
  assert.equal(r.body.truncated, true);
  assert.ok(r.body.patch.includes("（已截断）"));
  assert.ok(r.body.patch.length < 500 * 1024);
});

test("cherry-pick：跨分支摘取成功", async () => {
  git(["checkout", "-b", "cp-src"]);
  write("a.txt", "CP-1\n");
  git(["add", "-A"]);
  git(["commit", "-m", "cp: pick me"]);
  const pickSha = git(["rev-parse", "HEAD"]).trim();
  git(["checkout", "main"]);
  const r = await call(["git", "cherry-pick"], { cwd: repo, sha: pickSha });
  assert.equal(r.status, 200);
  assert.equal(r.body.sha, pickSha);
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "CP-1\n");
});

test("cherry-pick：冲突 409 + 中间态文件清单 + abort 复原", async () => {
  // 两分支从同一点各自改 a.txt 首行 → 摘取必冲突
  git(["checkout", "-b", "cp-a", "main"]);
  write("a.txt", "A-side\nshared\n");
  git(["add", "-A"]);
  git(["commit", "-m", "cp-a side"]);
  const aSha = git(["rev-parse", "HEAD"]).trim();
  git(["checkout", "-b", "cp-b", "main"]);
  write("a.txt", "B-side\nshared\n");
  git(["add", "-A"]);
  git(["commit", "-m", "cp-b side"]);
  git(["checkout", "cp-a"]);
  const r = await call(["git", "cherry-pick"], { cwd: repo, sha: aSha === git(["rev-parse", "HEAD"]).trim() ? "HEAD~1" : "cp-b" });
  assert.equal(r.status, 409);
  assert.equal(r.body.conflict, true);
  assert.ok(r.body.files.includes("a.txt"));
  assert.equal(existsSync(join(repo, ".git", "CHERRY_PICK_HEAD")), true); // 中间态在位
  const ab = await call(["git", "cherry-pick"], { cwd: repo, sha: "", abort: true });
  assert.equal(ab.status, 200);
  assert.equal(existsSync(join(repo, ".git", "CHERRY_PICK_HEAD")), false);
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "A-side\nshared\n"); // 内容复原
  const st = await call(["git", "refs"], { cwd: repo });
  assert.equal(st.body.dirtyCount, 0); // 工作区干净（走出中间态）
});

// ── folder "Add to .gitignore": trailing newline handling ───────────────────

test("ignore-add: prepend missing trailing newline, with idempotency / all-skipped / new-file cases", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-ignore-"));
  const r = join(dir, "repo");
  mkdirSync(r, { recursive: true });
  execFileSync("git", ["init"], { cwd: r });
  const gi = join(r, ".gitignore");

  // No trailing newline: the new entry must not be glued to the last line
  writeFileSync(gi, "keep.txt");
  const first = await call(["git", "ignore-add"], { cwd: r, paths: ["new-dir"] });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.added, ["new-dir"]);
  assert.equal(readFileSync(gi, "utf8"), "keep.txt\nnew-dir\n");

  // Repeated add: no duplicate write, content unchanged
  const again = await call(["git", "ignore-add"], { cwd: r, paths: ["new-dir"] });
  assert.deepEqual(again.body.added, []);
  assert.deepEqual(again.body.skipped, ["new-dir"]);
  assert.equal(readFileSync(gi, "utf8"), "keep.txt\nnew-dir\n");

  // All entries skipped but newline still missing: fix the newline anyway
  writeFileSync(gi, "new-dir");
  const fixNl = await call(["git", "ignore-add"], { cwd: r, paths: ["new-dir"] });
  assert.equal(fixNl.status, 200);
  assert.deepEqual(fixNl.body.skipped, ["new-dir"]);
  assert.equal(readFileSync(gi, "utf8"), "new-dir\n");

  // No .gitignore: the new file must not start with an empty line
  rmSync(gi);
  const fresh = await call(["git", "ignore-add"], { cwd: r, paths: ["fresh.txt"] });
  assert.equal(fresh.status, 200);
  assert.deepEqual(fresh.body.added, ["fresh.txt"]);
  assert.equal(readFileSync(gi, "utf8"), "fresh.txt\n");
});

// ── history surface（aiti-git-history 方案 §4：只读浏览 + revert/reset-soft 写口）──

test("history: 分页/过滤/refs 解析/深翻页上限", async () => {
  // fixture 仓已有 init 提交；补三个可过滤提交
  write("h1.txt", "h1\n");
  git(["add", "-A"]);
  git(["commit", "-m", "feat: history alpha"]);
  write("h2.txt", "h2\n");
  git(["add", "-A"]);
  git(["commit", "-m", "fix: history beta"]);

  let r = await call(["git", "history"], { cwd: repo, limit: 2 });
  assert.equal(r.status, 200);
  assert.equal(r.body.rows.length, 2);
  assert.equal(r.body.nextCursor, 2);
  assert.ok(r.body.rows[0].subject.length > 0);
  assert.match(r.body.rows.at(-1).sha, /^[0-9a-f]{40}$/);

  // 翻页：第二页用第一页的游标接续（fixture 提交数随用例增长，只断言接续语义）
  const p2 = await call(["git", "history"], { cwd: repo, cursor: r.body.nextCursor, limit: 2 });
  assert.equal(p2.status, 200);
  assert.ok(Array.isArray(p2.body.rows));
  assert.notDeepEqual(p2.body.rows.map((x) => x.sha), r.body.rows.map((x) => x.sha));
  // 越界游标（> 总数）：空页 + null；同时无过滤深翻页上限（cursor > 5000 → truncated）
  const far = await call(["git", "history"], { cwd: repo, cursor: 6000 });
  assert.equal(far.body.truncated, true);
  assert.deepEqual(far.body.rows, []);

  // 消息过滤（fixed + case-insensitive）
  const g = await call(["git", "history"], { cwd: repo, grep: "HISTORY ALPHA" });
  assert.equal(g.body.rows.length, 1);
  assert.match(g.body.rows[0].subject, /alpha/);

  // 路径过滤只留 touched 提交
  const pth = await call(["git", "history"], { cwd: repo, path: "h1.txt" });
  assert.equal(pth.body.rows.length, 1);

  // 无过滤深翻页上限（cursor > 5000 → truncated）
  const cap = await call(["git", "history"], { cwd: repo, cursor: 6000 });
  assert.equal(cap.body.truncated, true);
  assert.deepEqual(cap.body.rows, []);

  // ref 注入拒绝（fail 语义：参数校验 400）
  const bad = await call(["git", "history"], { cwd: repo, ref: "--exec=evil" });
  assert.equal(bad.status, 400);
});

test("file-history: --follow 重命名跟随 + 状态/± + merge 提交不破对齐", async () => {
  write("fh.txt", "one\n");
  git(["add", "-A"]);
  git(["commit", "-m", "fh: create"]);
  git(["mv", "fh.txt", "fh-renamed.txt"]);
  git(["commit", "-m", "fh: rename"]);
  write("fh-renamed.txt", "one\ntwo\n");
  git(["add", "-A"]);
  git(["commit", "-m", "fh: extend"]);

  const r = await call(["git", "file-history"], { cwd: repo, path: "fh-renamed.txt" });
  assert.equal(r.status, 200);
  const rows = r.body.rows;
  assert.equal(rows.length, 3);
  assert.equal(rows[0].status, "M");
  assert.equal(rows[0].additions, 1);
  const ren = rows.find((x) => x.status === "R");
  assert.ok(ren, "rename row present");
  assert.equal(ren.oldPath, "fh.txt");
  assert.equal(rows.at(-1).status, "A");
});

test("blame: 行区间 + porcelain 字段 + 上限窗", async () => {
  const r = await call(["git", "blame"], { cwd: repo, path: "fh-renamed.txt", startLine: 1, endLine: 10 });
  assert.equal(r.status, 200);
  assert.equal(r.body.lines.length, 2);
  assert.match(r.body.lines[0].sha, /^[0-9a-f]{40}$/);
  assert.equal(r.body.lines[0].content, "one");
  assert.ok(r.body.lines[0].author.length > 0);
  assert.ok(!Number.isNaN(Date.parse(r.body.lines[0].time)));
});

test("file-show: 内容/字节；二进制与缺失拒绝", async () => {
  const r = await call(["git", "file-show"], { cwd: repo, path: "fh-renamed.txt" });
  assert.equal(r.status, 200);
  assert.equal(r.body.content, "one\ntwo\n");
  assert.equal(r.body.binary, false);

  write("bin.dat", "");
  git(["add", "-A"]);
  git(["commit", "-m", "bin placeholder"]);
  // 写真实二进制（NUL 开头）
  write("bin.dat", Buffer.from([0, 1, 2, 0, 3]));
  git(["add", "-A"]);
  git(["commit", "-m", "bin real"]);
  const b = await call(["git", "file-show"], { cwd: repo, path: "bin.dat" });
  assert.equal(b.status, 200);
  assert.equal(b.body.binary, true);

  const miss = await call(["git", "file-show"], { cwd: repo, path: "not-exist.txt" });
  assert.equal(miss.status, 500);
});

test("compare/diff-file: rename 配对 + 分隔符安全", async () => {
  // 以 rename 提交本身为窗口（前面的用例会持续追加提交，HEAD~n 不可靠）
  const fh = await call(["git", "file-history"], { cwd: repo, path: "fh-renamed.txt" });
  const renRow = fh.body.rows.find((x) => x.status === "R");
  assert.ok(renRow, "rename commit located");
  const r = await call(["git", "compare"], { cwd: repo, base: renRow.sha + "^", target: renRow.sha });
  assert.equal(r.status, 200);
  const ren = r.body.files.find((f) => f.status === "R");
  assert.ok(ren, "rename detected");
  assert.equal(ren.oldPath, "fh.txt");
  assert.equal(ren.path, "fh-renamed.txt");

  // 越界路径拒绝（safeRel 抛裸 Error → 引擎兜底 500；ref 校验走 fail 400）
  const bad = await call(["git", "compare"], { cwd: repo, base: renRow.sha + "^", target: renRow.sha, paths: ["../outside"] });
  assert.ok(bad.status === 400 || bad.status === 500);

  const d = await call(["git", "diff-file"], { cwd: repo, base: renRow.sha + "^", target: renRow.sha, path: "fh-renamed.txt", oldPath: "fh.txt" });
  assert.equal(d.status, 200);
  assert.ok(d.body.patch.includes("fh.txt"));
});

test("reflog: HEAD@{n} selector + action 提取", async () => {
  const r = await call(["git", "reflog"], { cwd: repo });
  assert.equal(r.status, 200);
  assert.ok(r.body.rows.length >= 5);
  assert.match(r.body.rows[0].selector, /^HEAD@\{\d+\}$/);
  assert.ok(r.body.rows[0].action.length > 0);
});

test("reset-soft/mixed: hard 拒绝、from/to 审计语义、内容保全", async () => {
  // soft：HEAD 后移一位，index/worktree 不动
  const before = await call(["git", "refs"], { cwd: repo });
  const r = await call(["git", "reset-soft"], { cwd: repo, ref: "HEAD~1", mode: "soft" });
  assert.equal(r.status, 200);
  assert.notEqual(r.body.from, r.body.to);
  const after = await call(["git", "refs"], { cwd: repo });
  assert.equal(after.body.dirtyCount, before.body.dirtyCount + 1); // 回退的提交内容回到暂存区

  // hard 拒绝（400，不执行）
  const hard = await call(["git", "reset-soft"], { cwd: repo, ref: "HEAD~3", mode: "hard" });
  assert.equal(hard.status, 400);

  // mixed：index 一并重置
  const m = await call(["git", "reset-soft"], { cwd: repo, ref: "HEAD@{1}", mode: "mixed" });
  assert.equal(m.status, 200);

  // 非 soft/mixed 模式拒绝
  const other = await call(["git", "reset-soft"], { cwd: repo, ref: "HEAD", mode: "worktree" });
  assert.equal(other.status, 400);
});

test("revert: append 新提交 + 冲突 409 + abort 回原状", async () => {
  // 干净基线：前面用例可能留下 staged 内容（reset mixed 语义）——fixture 上硬重置到 HEAD
  git(["reset", "--hard"]);

  const before = await call(["git", "refs"], { cwd: repo });
  const r = await call(["git", "revert"], { cwd: repo, sha: "HEAD" });
  assert.equal(r.status, 200);
  const after = await call(["git", "history"], { cwd: repo, limit: 2 });
  assert.match(after.body.rows[0].subject, /Revert/);
  assert.notEqual(after.body.rows[0].sha, before.body.head);

  // 构造确定性冲突：提交 A 追加 "three"，提交 B 改写同文件其他行，revert A 与 B 上下文冲突
  write("fh-renamed.txt", "one\ntwo\nthree\n");
  git(["add", "-A"]);
  git(["commit", "-m", "fh: three"]);
  write("fh-renamed.txt", "one\nTWO\nthree\n");
  git(["add", "-A"]);
  git(["commit", "-m", "fh: two-caps"]);
  const hist = await call(["git", "history"], { cwd: repo, grep: "fh: three" });
  const c = await call(["git", "revert"], { cwd: repo, sha: hist.body.rows[0].sha.slice(0, 7) });
  assert.equal(c.status, 409);
  assert.equal(c.body.conflict, true);
  assert.ok(Array.isArray(c.body.files) && c.body.files.length > 0);

  // abort 回原状
  const a = await call(["git", "revert"], { cwd: repo, abort: true });
  assert.equal(a.status, 200);
  const settled = await call(["git", "refs"], { cwd: repo });
  assert.equal(settled.body.dirtyCount, 0);
});

// ── branch-row-menu plan (§3.1): refs meta / rename / force-delete / merge-base ──

test("refs.branchMeta: per-ref sha/ts (annotated tag peeled, upstream short)", async () => {
  // Anchor everything to main explicitly — earlier suites may leave HEAD detached/elsewhere.
  const full = git(["rev-parse", "main"]).trim();
  git(["tag", "plain-tag", "main"]);
  git(["tag", "-a", "ann-tag", "-m", "ann", "main"]);
  git(["remote", "add", "origin", join(tmp, "fake-remote")]);
  git(["update-ref", "refs/remotes/origin/main", full]);
  git(["branch", "--set-upstream-to=origin/main", "main"]);
  const r = await call(["git", "refs"], { cwd: repo });
  assert.equal(r.status, 200);
  const meta = r.body.branchMeta;
  assert.ok(meta && typeof meta === "object");
  // main: sha matches rev-parse, ts > 0, upstream short name carried
  const m = meta["main"];
  assert.ok(m && /^[0-9a-f]{7,40}$/.test(m.sha), "main meta sha");
  assert.ok(full.startsWith(m.sha), "main meta sha prefixes full sha");
  assert.ok(m.ts > 0, "main meta ts");
  assert.equal(m.up, "origin/main");
  // plain + annotated tag on the same commit → identical (peeled) sha
  const plain = meta["plain-tag"];
  const ann = meta["ann-tag"];
  assert.ok(plain && ann);
  assert.equal(plain.sha, ann.sha);
  assert.ok(full.startsWith(plain.sha));
  // remote ref present with meta too
  assert.ok(meta["origin/main"] && full.startsWith(meta["origin/main"].sha));
});

test("branch-rename: -m ok / old missing 404 / invalid new name 400", async () => {
  git(["branch", "ren-a"]);
  const r = await call(["git", "branch-rename"], { cwd: repo, name: "ren-a", newName: "ren-b" });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.ok(git(["branch", "--list", "ren-b"]).includes("ren-b"));
  assert.ok(!git(["branch", "--list", "ren-a"]).includes("ren-a"));

  const miss = await call(["git", "branch-rename"], { cwd: repo, name: "ren-a", newName: "ren-c" });
  assert.equal(miss.status, 404);

  git(["branch", "ren-c"]);
  const bad = await call(["git", "branch-rename"], { cwd: repo, name: "ren-c", newName: "bad..name" });
  assert.equal(bad.status, 400);
});

test("branch-delete force: -d 拒绝（未合并）→ -D 强删", async () => {
  git(["checkout", "-b", "del-force"]);
  write("del-force.txt", "only on branch\n");
  git(["add", "-A"]);
  git(["commit", "-m", "del: unmerged"]);
  git(["checkout", "main"]);

  const d1 = await call(["git", "branch-delete"], { cwd: repo, name: "del-force" });
  assert.ok(d1.status >= 400, "safe -d rejects unmerged branch");
  assert.ok(git(["branch", "--list", "del-force"]).includes("del-force"));

  const d2 = await call(["git", "branch-delete"], { cwd: repo, name: "del-force", force: true });
  assert.equal(d2.status, 200);
  assert.ok(!git(["branch", "--list", "del-force"]).includes("del-force"));
});

test("merge-base: common ancestor / <2 refs 400 / injection ref rejected", async () => {
  git(["checkout", "-b", "mb-b"]);
  write("mb.txt", "mb\n");
  git(["add", "-A"]);
  git(["commit", "-m", "mb: side"]);
  git(["checkout", "main"]);
  write("mb2.txt", "mb2\n");
  git(["add", "-A"]);
  git(["commit", "-m", "mb: main-side"]);

  const r = await call(["git", "merge-base"], { cwd: repo, refs: ["main", "mb-b"] });
  assert.equal(r.status, 200);
  const sha = r.body.sha;
  assert.ok(/^[0-9a-f]{7,40}$/.test(sha), "merge-base returns a sha");

  const few = await call(["git", "merge-base"], { cwd: repo, refs: ["main"] });
  assert.equal(few.status, 400);
  const bad = await call(["git", "merge-base"], { cwd: repo, refs: ["main", "HEAD;rm -rf /"] });
  assert.ok(bad.status >= 400, "injection-looking ref rejected");
});

// ── force push (history rewrite): rejected fast-forward → dated backup branch → overwrite ──

test("push: 分叉被拒 → force-with-lease 覆盖（fetch 后），备份分支保留旧上游", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-force-"));
  const bare = join(dir, "origin.git");
  execFileSync("git", ["init", "--bare", "-b", "main", bare]);
  const work = join(dir, "w");
  execFileSync("git", ["clone", bare, work]);
  const g = (args, cwd = work) => execFileSync("git", args, { cwd, encoding: "utf8" });
  g(["config", "user.email", "p@t.local"]);
  g(["config", "user.name", "p"]);
  writeFileSync(join(work, "f.txt"), "1\n");
  g(["add", "-A"]);
  g(["commit", "-m", "c1"]);
  g(["push", "-u", "origin", "main"]);

  // Upstream moves on from another clone (the commit our rewritten history drops).
  const other = join(dir, "o");
  execFileSync("git", ["clone", bare, other]);
  const go = (args) => execFileSync("git", args, { cwd: other, encoding: "utf8" });
  go(["config", "user.email", "o@t.local"]);
  go(["config", "user.name", "o"]);
  writeFileSync(join(other, "o.txt"), "o\n");
  go(["add", "-A"]);
  go(["commit", "-m", "upstream-only"]);
  go(["push", "origin", "main"]);
  const upstreamTip = go(["rev-parse", "HEAD"]).trim();

  // Local rewrite (amend) → diverged; fetch updates origin/main for the lease.
  writeFileSync(join(work, "f.txt"), "1-rewritten\n");
  g(["commit", "-a", "--amend", "-m", "c1 (rewritten)"]);
  const rewritten = g(["rev-parse", "HEAD"]).trim();
  await call(["git", "fetch"], { cwd: work });

  const plain = await call(["git", "push"], { cwd: work });
  assert.equal(plain.status, 500, "non-fast-forward push is rejected");
  assert.match(String(plain.body?.error || ""), /push 失败/);

  const mk = await call(["git", "branch-create"], { cwd: work, name: "backup/2026-12-12-0751", from: "origin/main", checkout: false });
  assert.equal(mk.status, 200);
  const bp = await call(["git", "push"], { cwd: work, remote: "origin", branch: "backup/2026-12-12-0751" });
  assert.equal(bp.status, 200, "backup branch reaches the remote");

  const fp = await call(["git", "push"], { cwd: work, force: true });
  assert.equal(fp.status, 200, "force push overwrites upstream");
  assert.equal(g(["rev-parse", "refs/remotes/origin/main"]).trim(), rewritten);
  // The dropped upstream commit is recoverable from the pushed backup branch.
  assert.equal(g(["rev-parse", "refs/remotes/origin/backup/2026-12-12-0751"]).trim(), upstreamTip);
  rmSync(dir, { recursive: true, force: true });
});

// ── init / remote / snapshot / ahead-behind ────────────────────────────────

const gitAt = (dir, args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
function initRepo(dir, branch = "main") {
  mkdirSync(dir, { recursive: true });
  gitAt(dir, ["init", "-q"]);
  gitAt(dir, ["symbolic-ref", "HEAD", "refs/heads/" + branch]);
  gitAt(dir, ["config", "user.email", "t@t.local"]);
  gitAt(dir, ["config", "user.name", "t"]);
}
function commitFile(dir, rel, content, msg) {
  writeFileSync(join(dir, rel), content);
  gitAt(dir, ["add", "-A"]);
  gitAt(dir, ["commit", "-qm", msg]);
}

test("init：新目录可初始化 / 指定分支 / 仓库内或已有 .git 均 409", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-init-"));
  const a = join(dir, "a");
  mkdirSync(a, { recursive: true });
  const r1 = await call(["git", "init"], { cwd: a });
  assert.equal(r1.status, 200);
  assert.ok(existsSync(join(a, ".git")));
  assert.ok(r1.body.branch);
  assert.equal((await call(["git", "init"], { cwd: a })).status, 409);

  const b = join(dir, "b");
  mkdirSync(b, { recursive: true });
  const rb = await call(["git", "init"], { cwd: b, initialBranch: "trunk" });
  assert.equal(rb.status, 200);
  assert.equal(gitAt(b, ["symbolic-ref", "--short", "HEAD"]).trim(), "trunk");

  const inside = join(dir, "inside");
  initRepo(inside);
  const sub = join(inside, "sub");
  mkdirSync(sub);
  assert.equal((await call(["git", "init"], { cwd: sub })).status, 409);

  const broken = join(dir, "broken");
  mkdirSync(join(broken, ".git"), { recursive: true });
  assert.equal((await call(["git", "init"], { cwd: broken })).status, 409);

  assert.equal((await call(["git", "init"], { cwd: "relative/dir" })).status, 400);

  const bare = join(dir, "bare.git");
  execFileSync("git", ["init", "--bare", "-q", bare]);
  assert.equal((await call(["git", "init"], { cwd: bare })).status, 409);
  rmSync(dir, { recursive: true, force: true });
});

test("remote：add/list/set-url/rename/remove + URL 校验 + CRLF/多 URL + 凭据脱敏", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-remote-"));
  initRepo(dir);
  commitFile(dir, "a.txt", "a\n", "c1");
  const tokenUrl = "https://user:sekret-token@example.com/repo.git";
  assert.equal((await call(["git", "remote", "add"], { cwd: dir, name: "origin", url: tokenUrl })).status, 200);
  const l1 = await call(["git", "remote", "list"], { cwd: dir });
  assert.equal(l1.status, 200);
  assert.equal(l1.body.remotes[0].name, "origin");
  assert.equal(l1.body.remotes[0].fetchUrl, tokenUrl);

  assert.equal((await call(["git", "remote", "add"], { cwd: dir, name: "origin", url: "https://x/y.git" })).status, 409);
  assert.equal((await call(["git", "remote", "add"], { cwd: dir, name: "evil", url: 'ext::sh -c "echo pwned"' })).status, 400);
  assert.equal((await call(["git", "remote", "add"], { cwd: dir, name: "dash", url: "-oops" })).status, 400);

  assert.equal((await call(["git", "remote", "set-url"], { cwd: dir, name: "origin", url: "https://example.com/new.git" })).status, 200);
  assert.equal((await call(["git", "remote", "set-url"], { cwd: dir, name: "origin", url: "git@example.com:push.git", push: true })).status, 200);
  const l2 = await call(["git", "remote", "list"], { cwd: dir });
  assert.equal(l2.body.remotes[0].fetchUrl, "https://example.com/new.git");
  assert.equal(l2.body.remotes[0].pushUrl, "git@example.com:push.git");

  assert.equal((await call(["git", "remote", "rename"], { cwd: dir, name: "origin", newName: "upstream" })).status, 200);
  assert.equal((await call(["git", "remote", "list"], { cwd: dir })).body.remotes[0].name, "upstream");
  assert.equal((await call(["git", "remote", "remove"], { cwd: dir, name: "upstream" })).status, 200);
  assert.equal((await call(["git", "remote", "list"], { cwd: dir })).body.remotes.length, 0);
  assert.equal((await call(["git", "remote", "remove"], { cwd: dir, name: "nope" })).status, 404);

  const parsed = parseRemoteV("origin\thttps://a (fetch)\r\norigin\thttps://b (fetch)\r\norigin\thttps://p (push)\r\n");
  assert.deepEqual(parsed, [{ name: "origin", fetchUrls: ["https://a", "https://b"], pushUrls: ["https://p"] }]);
  assert.equal(redactUrl(tokenUrl), "https://user:***@example.com/repo.git");
  assert.equal(redactUrl("https://token@example.com/repo.git"), "https://***@example.com/repo.git");

  const audit = readFileSync(join(configDir, "state", "aiti-git-ops", "git-ops.jsonl"), "utf8");
  assert.ok(!audit.includes("sekret-token"), "audit log redacts credentials");
  rmSync(dir, { recursive: true, force: true });
});

test("ahead-behind：正常计数 / unborn HEAD 退化 / 不存在 ref 404", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-ab-"));
  initRepo(dir);
  commitFile(dir, "a.txt", "1\n", "c1");
  gitAt(dir, ["branch", "base", "HEAD"]);
  commitFile(dir, "a.txt", "2\n", "c2");
  const r1 = await call(["git", "ahead-behind"], { cwd: dir, ref: "base" });
  assert.equal(r1.status, 200);
  assert.deepEqual([r1.body.ahead, r1.body.behind], [1, 0]);
  gitAt(dir, ["checkout", "-q", "base"]);
  commitFile(dir, "b.txt", "b\n", "side");
  const r2 = await call(["git", "ahead-behind"], { cwd: dir, ref: "main" });
  assert.deepEqual([r2.body.ahead, r2.body.behind], [1, 1]);
  assert.equal((await call(["git", "ahead-behind"], { cwd: dir, ref: "no-such-ref" })).status, 404);
  const miss = await call(["git", "ahead-behind"], { cwd: dir, ref: "origin/no-such", missingOk: true });
  assert.equal(miss.status, 200);
  assert.equal(miss.body.missing, true);
  assert.ok(miss.body.ahead >= 1);
  assert.equal(miss.body.behind, 0);

  const unborn = join(dir, "unborn");
  initRepo(unborn);
  gitAt(unborn, ["remote", "add", "origin", dir]);
  gitAt(unborn, ["fetch", "-q", "origin"]);
  const r3 = await call(["git", "ahead-behind"], { cwd: unborn, ref: "origin/base" });
  assert.equal(r3.status, 200);
  assert.equal(r3.body.ahead, 0);
  assert.ok(r3.body.behind >= 1);
  rmSync(dir, { recursive: true, force: true });
});

test("pull 快照：dirty → 隐藏 ref 可恢复；成功后收敛为 1；失败保留现场", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-snap-"));
  const up = join(dir, "up.git");
  execFileSync("git", ["init", "--bare", "-q", up]);
  execFileSync("git", ["--git-dir", up, "symbolic-ref", "HEAD", "refs/heads/main"]);
  const seed = join(dir, "seed");
  initRepo(seed);
  commitFile(seed, "f.txt", "base\n", "c1");
  gitAt(seed, ["remote", "add", "origin", up]);
  gitAt(seed, ["push", "-q", "-u", "origin", "main"]);
  const w = join(dir, "w");
  execFileSync("git", ["clone", "-q", up, w]);
  gitAt(w, ["config", "user.email", "t@t.local"]);
  gitAt(w, ["config", "user.name", "t"]);
  const refs = () => gitAt(w, ["for-each-ref", "--format=%(refname)", "refs/aiti/git-ops/backup/"]).trim().split("\n").filter(Boolean);

  writeFileSync(join(w, "f.txt"), "dirty\n");
  writeFileSync(join(w, "u.txt"), "untracked\n");
  const r1 = await call(["git", "pull"], { cwd: w, remote: "origin", branch: "main", mode: "ff-only" });
  assert.equal(r1.status, 200);
  assert.ok(r1.body.backup?.ref, "dirty pull creates a snapshot ref");
  assert.equal(gitAt(w, ["show", r1.body.backup.ref + ":f.txt"]), "dirty\n");
  assert.equal(refs().length, 1);

  gitAt(w, ["checkout", "--", "f.txt"]); // clean the tracked change; u.txt stays untracked
  const r2 = await call(["git", "pull"], { cwd: w, remote: "origin", branch: "main", mode: "ff-only" });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.backup?.ref, null, "clean worktree: HEAD is the snapshot");
  assert.equal(refs().length, 1, "successful pull keeps one snapshot");

  writeFileSync(join(w, "f.txt"), "local\n");
  gitAt(w, ["commit", "-aqm", "local"]);
  const other = join(dir, "o");
  execFileSync("git", ["clone", "-q", up, other]);
  gitAt(other, ["config", "user.email", "t@t.local"]);
  gitAt(other, ["config", "user.name", "t"]);
  writeFileSync(join(other, "f.txt"), "remote\n");
  gitAt(other, ["commit", "-aqm", "remote"]);
  gitAt(other, ["push", "-q", "origin", "main"]);
  writeFileSync(join(w, "f.txt"), "dirty-before-failure\n");
  const r3 = await call(["git", "pull"], { cwd: w, remote: "origin", branch: "main", mode: "rebase", autoStash: true });
  assert.equal(r3.status, 500);
  assert.match(String(r3.body?.error || ""), /pull 失败/);
  const kept = refs();
  assert.ok(kept.length >= 1, "failed pull keeps its snapshot");
  // refs are stamped to the second: two snapshots inside one second sort alphabetically by the
  // random suffix, so pick by content instead of assuming the last name is the newest one.
  assert.ok(kept.some((r) => gitAt(w, ["show", r + ":f.txt"]).includes("dirty-before-failure")));
  try { gitAt(w, ["rebase", "--abort"]); } catch { /* no rebase in progress */ }
  rmSync(dir, { recursive: true, force: true });
});

test("detached：pull 前建 backup/detached-*，push 用 HEAD:<branch>", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-det-"));
  const bare = join(dir, "origin.git");
  execFileSync("git", ["init", "--bare", "-q", bare]);
  const w = join(dir, "w");
  initRepo(w);
  commitFile(w, "f.txt", "1\n", "c1");
  gitAt(w, ["remote", "add", "origin", bare]);
  gitAt(w, ["push", "-q", "-u", "origin", "main"]);
  gitAt(w, ["checkout", "-q", "--detach", "HEAD"]);
  const old = gitAt(w, ["rev-parse", "HEAD"]).trim();
  const r = await call(["git", "pull"], { cwd: w, remote: "origin", branch: "main", mode: "ff-only" });
  assert.equal(r.status, 200);
  const b = r.body.backup?.detachedBranch;
  assert.ok(b && b.startsWith("backup/detached-"));
  assert.equal(gitAt(w, ["rev-parse", b]).trim(), old);

  writeFileSync(join(w, "g.txt"), "2\n");
  gitAt(w, ["add", "-A"]);
  gitAt(w, ["commit", "-qm", "c2"]);
  const newHead = gitAt(w, ["rev-parse", "HEAD"]).trim();
  const pushed = await call(["git", "push"], { cwd: w, remote: "origin", branch: "pushed", fromHead: true });
  assert.equal(pushed.status, 200);
  assert.equal(gitAt(bare, ["rev-parse", "refs/heads/pushed"]).trim(), newHead);

  // Without fromHead, an explicit branch keeps local-branch semantics even when detached
  // (the force-push backup branch path relies on it).
  gitAt(w, ["branch", "local-backup", old]);
  const bpush = await call(["git", "push"], { cwd: w, remote: "origin", branch: "local-backup" });
  assert.equal(bpush.status, 200);
  assert.equal(gitAt(bare, ["rev-parse", "refs/heads/local-backup"]).trim(), old);
  rmSync(dir, { recursive: true, force: true });
});

test("push：按目标分支判断 upstream（当前分支有 upstream 时也正确 -u）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-push-"));
  const bare = join(dir, "origin.git");
  execFileSync("git", ["init", "--bare", "-q", bare]);
  const w = join(dir, "w");
  initRepo(w);
  commitFile(w, "f.txt", "1\n", "c1");
  gitAt(w, ["remote", "add", "origin", bare]);
  gitAt(w, ["push", "-q", "-u", "origin", "main"]);
  gitAt(w, ["branch", "other"]);
  const r = await call(["git", "push"], { cwd: w, remote: "origin", branch: "other" });
  assert.equal(r.status, 200);
  assert.equal(gitAt(w, ["for-each-ref", "--format=%(upstream:short)", "refs/heads/other"]).trim(), "origin/other");
  assert.equal(gitAt(bare, ["rev-parse", "refs/heads/other"]).trim(), gitAt(w, ["rev-parse", "other"]).trim());

  // fromHead: push HEAD to a differently named remote branch without touching tracking config
  const headTarget = await call(["git", "push"], { cwd: w, remote: "origin", branch: "head-target", fromHead: true });
  assert.equal(headTarget.status, 200);
  assert.equal(gitAt(bare, ["rev-parse", "refs/heads/head-target"]).trim(), gitAt(w, ["rev-parse", "HEAD"]).trim());
  assert.equal(gitAt(w, ["for-each-ref", "--format=%(upstream:short)", "refs/heads/main"]).trim(), "origin/main");
  rmSync(dir, { recursive: true, force: true });
});

test("refs.dirtyFiles：超过 200 条污染区时冲突项仍保留在前列", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-conflict-"));
  initRepo(dir);
  mkdirSync(join(dir, "sub"), { recursive: true });
  commitFile(dir, "sub/conflict.txt", "base\n", "base");
  gitAt(dir, ["checkout", "-qb", "other"]);
  commitFile(dir, "sub/conflict.txt", "theirs\n", "theirs");
  gitAt(dir, ["checkout", "-q", "main"]);
  commitFile(dir, "sub/conflict.txt", "ours\n", "ours");
  try {
    gitAt(dir, ["merge", "other"]);
    assert.fail("merge should conflict");
  } catch { /* expected non-zero exit for the conflicting merge */ }
  // >200 other dirty entries that sort BEFORE the conflicted path.
  for (let i = 0; i < 210; i++) {
    writeFileSync(join(dir, "a" + String(i).padStart(3, "0") + ".txt"), "x\n");
  }
  const refs = await call(["git", "refs"], { cwd: dir });
  assert.equal(refs.status, 200);
  assert.equal(refs.body.dirtyFiles.length, 200);
  const conflict = refs.body.dirtyFiles.find((f) => f.path === "sub/conflict.txt");
  assert.ok(conflict, "unmerged path survives the dirtyFiles cap");
  assert.equal(conflict.xy, "UU");
  rmSync(dir, { recursive: true, force: true });
});

test("conflict：refs 报告 merge 状态与 conflicts；resolve-conflict 采用 ours + continue 提交合并", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-resolve-"));
  initRepo(dir);
  commitFile(dir, "f.txt", "base\n", "base");
  gitAt(dir, ["checkout", "-qb", "other"]);
  commitFile(dir, "f.txt", "theirs\n", "theirs");
  gitAt(dir, ["checkout", "-q", "main"]);
  commitFile(dir, "f.txt", "ours\n", "ours");
  try { gitAt(dir, ["merge", "other"]); } catch { /* expected conflict */ }

  let refs = await call(["git", "refs"], { cwd: dir });
  assert.equal(refs.body.operation, "merge");
  assert.deepEqual(refs.body.conflicts, ["f.txt"]);
  assert.equal(refs.body.dirtyFiles[0].xy, "UU");

  // Continue must refuse while conflicts remain.
  const blocked = await call(["git", "op", "continue"], { cwd: dir });
  assert.equal(blocked.status, 409);
  assert.deepEqual(blocked.body.files, ["f.txt"]);

  const resolved = await call(["git", "resolve-conflict"], { cwd: dir, path: "f.txt", side: "ours" });
  assert.equal(resolved.status, 200);
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "ours\n");
  refs = await call(["git", "refs"], { cwd: dir });
  assert.equal(refs.body.operation, "merge");
  assert.deepEqual(refs.body.conflicts, []);

  const cont = await call(["git", "op", "continue"], { cwd: dir });
  assert.equal(cont.status, 200);
  refs = await call(["git", "refs"], { cwd: dir });
  assert.equal(refs.body.operation, null);
  assert.deepEqual(refs.body.conflicts, []);
  const parents = gitAt(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(/\s+/);
  assert.equal(parents.length, 3, "merge commit has two parents");
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "ours\n");
  rmSync(dir, { recursive: true, force: true });
});

test("conflict：resolve-conflict 采用 theirs 的删除侧（modify/delete）+ op abort 恢复原状", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-abort-"));
  initRepo(dir);
  commitFile(dir, "keep.txt", "base\n", "base");
  writeFileSync(join(dir, "gone.txt"), "base\n");
  gitAt(dir, ["add", "-A"]);
  gitAt(dir, ["commit", "-qm", "base-gone"]);
  gitAt(dir, ["checkout", "-qb", "other"]);
  gitAt(dir, ["rm", "-q", "gone.txt"]);
  gitAt(dir, ["commit", "-qm", "delete gone"]);
  gitAt(dir, ["checkout", "-q", "main"]);
  writeFileSync(join(dir, "gone.txt"), "ours-modified\n");
  gitAt(dir, ["commit", "-qam", "modify gone"]);
  try { gitAt(dir, ["merge", "other"]); } catch { /* expected conflict */ }

  let refs = await call(["git", "refs"], { cwd: dir });
  assert.equal(refs.body.operation, "merge");
  assert.deepEqual(refs.body.conflicts, ["gone.txt"]);
  const resolved = await call(["git", "resolve-conflict"], { cwd: dir, path: "gone.txt", side: "theirs" });
  assert.equal(resolved.status, 200);
  assert.equal(existsSync(join(dir, "gone.txt")), false, "theirs deleted the file → deletion resolution");
  refs = await call(["git", "refs"], { cwd: dir });
  assert.deepEqual(refs.body.conflicts, []);

  const aborted = await call(["git", "op", "abort"], { cwd: dir });
  assert.equal(aborted.status, 200);
  refs = await call(["git", "refs"], { cwd: dir });
  assert.equal(refs.body.operation, null);
  assert.deepEqual(refs.body.conflicts, []);
  assert.equal(readFileSync(join(dir, "gone.txt"), "utf8"), "ours-modified\n");
  assert.equal(existsSync(join(dir, ".git", "MERGE_HEAD")), false);
  rmSync(dir, { recursive: true, force: true });
});

test("conflict：rebase 冲突 → refs.operation=rebase；resolve theirs + continue 完成变基", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ops-rebase-"));
  initRepo(dir);
  commitFile(dir, "f.txt", "base\n", "base");
  gitAt(dir, ["checkout", "-qb", "feat"]);
  commitFile(dir, "f.txt", "feat\n", "feat change");
  gitAt(dir, ["checkout", "-q", "main"]);
  commitFile(dir, "f.txt", "main\n", "main change");
  gitAt(dir, ["checkout", "-q", "feat"]);
  try { gitAt(dir, ["rebase", "main"]); } catch { /* expected conflict */ }

  let refs = await call(["git", "refs"], { cwd: dir });
  assert.equal(refs.body.operation, "rebase");
  assert.deepEqual(refs.body.conflicts, ["f.txt"]);

  const resolved = await call(["git", "resolve-conflict"], { cwd: dir, path: "f.txt", side: "theirs" });
  assert.equal(resolved.status, 200);
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "feat\n");
  const cont = await call(["git", "op", "continue"], { cwd: dir });
  assert.equal(cont.status, 200);
  refs = await call(["git", "refs"], { cwd: dir });
  assert.equal(refs.body.operation, null);
  assert.equal(gitAt(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "feat");
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "feat\n");
  assert.equal(gitAt(dir, ["log", "-1", "--pretty=%s"]).trim(), "feat change");
  rmSync(dir, { recursive: true, force: true });
});
