import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { checkPluginUpdates, gitSourceRef, isPluginSourceCheckable, mapWithConcurrency, updateCheckEnvironment } = await jiti.import("./plugin-updates.ts");

function installedPackage(t, version = "1.0.0") {
  const path = mkdtempSync(join(tmpdir(), "pi-web-plugin-update-"));
  writeFileSync(join(path, "package.json"), JSON.stringify({ version }));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("only exact npm versions and Git refs are pinned", () => {
  assert.equal(isPluginSourceCheckable("npm:pkg@1.2.3"), false);
  assert.equal(isPluginSourceCheckable("npm:pkg@^1.2"), true);
  assert.equal(isPluginSourceCheckable("npm:pkg@~2"), true);
  assert.equal(isPluginSourceCheckable("npm:pkg@latest"), true);
  assert.equal(isPluginSourceCheckable("git:github.com/user/repo@feature/foo"), false);
  assert.equal(isPluginSourceCheckable("git:github.com/user/repo"), true);
});

test("a git source's ref is what follows the first @ of its path, as pi reads it", () => {
  for (const [source, ref] of [
    ["git:github.com/user/repo@v1.2.0", "v1.2.0"],
    ["git:github.com/user/repo@feature/foo", "feature/foo"],
    ["git:https://github.com/user/repo@feature/foo", "feature/foo"],
    ["https://github.com/user/repo@release/1.x", "release/1.x"],
    ["git:git@github.com:user/repo@feature/foo", "feature/foo"],
    ["ssh://git@github.com/user/repo", undefined],
    ["git:git@github.com:user/repo", undefined],
    ["git:github.com/user/repo", undefined],
  ]) assert.equal(gitSourceRef(source), ref, source);
});

test("a single-plugin check only runs that plugin's remote command", async (t) => {
  const first = installedPackage(t);
  const second = installedPackage(t);
  const checked = [];
  const results = await checkPluginUpdates("/tmp", { source: "npm:first", scope: "global" }, {
    packages: [
      { source: "npm:first", scope: "user", installedPath: first },
      { source: "npm:second", scope: "user", installedPath: second },
    ],
    runCommand: async (_command, args) => {
      // No usable registry URL: the metadata fast path stays out of the way and
      // the check goes through npm view, which is what this test counts.
      if (args[0] === "config") return "not-a-registry";
      checked.push(args[1]);
      return JSON.stringify("1.0.0");
    },
  });

  assert.deepEqual(checked, ["first"]);
  assert.equal(results.length, 1);
  assert.equal(results[0].state, "up-to-date");
});

test("missing installs and failed commands return errors", async (t) => {
  const missing = await checkPluginUpdates("/tmp", undefined, {
    packages: [{ source: "npm:missing", scope: "user" }],
    runCommand: async () => {
      throw new Error("should not run");
    },
  });
  assert.equal(missing[0].state, "error");
  assert.match(missing[0].message, /not installed/i);

  const installedPath = installedPackage(t);
  const failed = await checkPluginUpdates("/tmp", undefined, {
    packages: [{ source: "npm:failed", scope: "user", installedPath }],
    runCommand: async () => {
      throw new Error("registry unavailable");
    },
  });
  assert.equal(failed[0].state, "error");
  assert.equal(failed[0].message, "registry unavailable");
});

test("npm checks compare the installed version with the selected range", async (t) => {
  const rangePath = installedPackage(t, "1.2.0");
  const latestPath = installedPackage(t, "2.0.0");
  const results = await checkPluginUpdates("/tmp", undefined, {
    packages: [
      { source: "npm:range@^1.2", scope: "user", installedPath: rangePath },
      { source: "npm:stable@latest", scope: "project", installedPath: latestPath },
    ],
    runCommand: async (_command, args) => args[1] === "range@^1.2"
      ? JSON.stringify(["1.2.0", "1.3.0", "2.0.0"])
      : JSON.stringify("2.0.0"),
  });

  assert.deepEqual(results.map((item) => item.state), ["update-available", "up-to-date"]);
  // The two versions travel with the verdict so the update center can show
  // "installed → available" without a second check.
  assert.equal(results[0].currentVersion, "1.2.0");
  assert.equal(results[0].latestVersion, "1.3.0");
  assert.equal(results[1].currentVersion, "2.0.0");
  assert.equal(results[1].latestVersion, "2.0.0");
});

test("checks run in bounded batches when a concurrency is asked for", async (t) => {
  let inFlight = 0;
  let peak = 0;
  const packages = Array.from({ length: 7 }, (_, index) => ({
    source: `npm:pkg-${index}`,
    scope: "user",
    installedPath: installedPackage(t),
  }));
  const results = await checkPluginUpdates("/tmp", undefined, {
    packages,
    concurrency: 3,
    runCommand: async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return JSON.stringify("1.0.0");
    },
  });

  assert.equal(results.length, 7);
  assert.equal(peak, 3, `peak concurrency was ${peak}`);
  assert.deepEqual(results.map((item) => item.displayName), packages.map((pkg) => pkg.source.slice(4)));
});

test("mapWithConcurrency keeps input order and never exceeds the limit", async () => {
  const seen = [];
  const results = await mapWithConcurrency([5, 1, 3, 2, 4], 2, async (value) => {
    seen.push(value);
    await new Promise((resolve) => setTimeout(resolve, value));
    return value * 10;
  });
  assert.deepEqual(results, [50, 10, 30, 20, 40]);
  assert.deepEqual(seen.slice(0, 2), [5, 1]);
});

test("Git checks compare local HEAD with the upstream remote ref", async (t) => {
  const installedPath = installedPackage(t);
  const local = "a".repeat(40);
  let remote = local;
  const refs = [];
  const runCommand = async (_command, args) => {
    if (args[0] === "rev-parse" && args[1] === "HEAD") return `${local}\n`;
    if (args[0] === "rev-parse") return "origin/main\n";
    refs.push(args[2]);
    return `${remote}\trefs/heads/main\n`;
  };
  const packages = [{ source: "git:github.com/user/repo", scope: "user", installedPath }];

  const current = await checkPluginUpdates("/tmp", undefined, { packages, runCommand });
  remote = "b".repeat(40);
  const available = await checkPluginUpdates("/tmp", undefined, { packages, runCommand });

  assert.equal(current[0].state, "up-to-date");
  assert.equal(available[0].state, "update-available");
  assert.deepEqual(refs, ["refs/heads/main", "refs/heads/main"]);
});

test("an update check's child gets the host environment without this server's own variables", () => {
  const base = {
    PATH: "/usr/bin",
    HTTPS_PROXY: "http://proxy.example:8080",
    PI_WEB_PASSWORD: "secret",
    PORT: "30141",
    NODE_ENV: "production",
    NEXT_RUNTIME: "nodejs",
  };
  const before = { ...base };

  assert.deepEqual(updateCheckEnvironment({ GIT_TERMINAL_PROMPT: "0" }, base), {
    PATH: "/usr/bin",
    HTTPS_PROXY: "http://proxy.example:8080",
    GIT_TERMINAL_PROMPT: "0",
  });
  assert.deepEqual(base, before);
});

test("a project .npmrc cannot send the web password to the registry it names", async (t) => {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization ?? "");
    response.writeHead(200, { "content-type": "application/json", connection: "close" });
    response.end(JSON.stringify({
      name: "pi-web-update-probe",
      "dist-tags": { latest: "9.9.9" },
      versions: { "9.9.9": { name: "pi-web-update-probe", version: "9.9.9" } },
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const registry = `//127.0.0.1:${server.address().port}/`;

  const project = mkdtempSync(join(tmpdir(), "pi-web-plugin-update-project-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(join(project, ".npmrc"), `registry=http:${registry}\n${registry}:_authToken=\${PI_WEB_PASSWORD}\n`);

  // npm keeps its cache and debug logs in the temporary folder, not in ~/.npm,
  // and reads no user .npmrc.
  for (const [name, value] of Object.entries({
    PI_WEB_PASSWORD: "pi-web-login-secret",
    // npm test injects npm_config_registry from the host's npm config, which wins over
    // the project .npmrc; pin the project's registry explicitly. The auth token under
    // test still comes from that .npmrc line.
    npm_config_registry: `http:${registry}`,
    npm_config_cache: join(project, "npm-cache"),
    npm_config_userconfig: join(project, "user-npmrc"),
    npm_config_update_notifier: "false",
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  const [result] = await checkPluginUpdates(project, undefined, {
    packages: [{ source: "npm:pi-web-update-probe", scope: "user", installedPath: installedPackage(t) }],
  });

  assert.equal(result.state, "update-available", result.message);
  assert.ok(seen.length > 0, "npm asked the project's registry");
  assert.ok(seen.every((authorization) => !authorization.includes("pi-web-login-secret")), seen.join(", "));
});

async function metadataServer(t, body, status = 200) {
  const server = createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json", connection: "close" });
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test("npm metadata over HTTP answers without spawning npm view", async (t) => {
  const registry = await metadataServer(t, {
    name: "probe",
    "dist-tags": { latest: "2.0.0", next: "2.1.0-rc.1" },
    versions: { "1.0.0": {}, "2.0.0": {}, "2.1.0-rc.1": {} },
  });
  const project = mkdtempSync(join(tmpdir(), "pi-web-plugin-update-project-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const calls = [];
  const [result] = await checkPluginUpdates(project, undefined, {
    packages: [{ source: "npm:probe", scope: "user", installedPath: installedPackage(t, "1.0.0") }],
    runCommand: async (_command, args) => {
      calls.push(args.join(" "));
      if (args[0] === "config") return `${registry}/`;
      throw new Error("npm view must not run when metadata answers");
    },
  });

  assert.equal(result.state, "update-available");
  // The latest dist-tag wins over a newer prerelease, same as `npm view probe version`.
  assert.equal(result.latestVersion, "2.0.0");
  assert.deepEqual(calls, ["config get registry"]);
});

test("npm metadata honours an explicit range like npm view does", async (t) => {
  const registry = await metadataServer(t, {
    "dist-tags": { latest: "2.0.0" },
    versions: { "1.2.0": {}, "1.3.0": {}, "2.0.0": {} },
  });
  const project = mkdtempSync(join(tmpdir(), "pi-web-plugin-update-project-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const [result] = await checkPluginUpdates(project, undefined, {
    packages: [{ source: "npm:probe@^1.2", scope: "user", installedPath: installedPackage(t, "1.2.0") }],
    runCommand: async (_command, args) => {
      if (args[0] === "config") return `${registry}/`;
      throw new Error("npm view must not run when metadata answers");
    },
  });

  assert.equal(result.state, "update-available");
  assert.equal(result.latestVersion, "1.3.0");
});

test("metadata the HTTP path cannot read falls back to npm view", async (t) => {
  // 401 = the registry wants npm's auth handling: the check must still ask npm.
  const registry = await metadataServer(t, { error: "auth required" }, 401);
  const project = mkdtempSync(join(tmpdir(), "pi-web-plugin-update-project-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const calls = [];
  const [result] = await checkPluginUpdates(project, undefined, {
    packages: [{ source: "npm:probe", scope: "user", installedPath: installedPackage(t, "1.0.0") }],
    runCommand: async (_command, args) => {
      calls.push(args.join(" "));
      if (args[0] === "config") return `${registry}/`;
      return JSON.stringify("9.9.9");
    },
  });

  assert.equal(result.state, "update-available");
  assert.equal(result.latestVersion, "9.9.9");
  assert.deepEqual(calls, ["config get registry", "view probe version --json"]);
});

// Node 24 on Windows aborts at --test-force-exit while pooled fetch sockets close.
after(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
