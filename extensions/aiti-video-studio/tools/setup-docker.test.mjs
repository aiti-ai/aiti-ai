/**
 * setup-docker.test — real docker e2e for scene.setup.launch type:"docker".
 * Skips when the docker daemon is unreachable or the node:22-bookworm image is absent
 * (no network pulls in tests).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import net from "node:net";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { probeTcp, runEnvironmentSetup, cleanupEnvironment } from "../runner/env-setup.mjs";

const IMAGE = "node:22-bookworm";

function dockerAvailable() {
  try {
    execFileSync("docker", ["info", "--format", "ok"], { stdio: "pipe", timeout: 8000 });
    const images = execFileSync("docker", ["images", "--format", "{{.Repository}}:{{.Tag}}"], { stdio: "pipe", timeout: 8000 }).toString();
    return images.split("\n").some((l) => l.trim() === IMAGE);
  } catch {
    return false;
  }
}

function freePort() {
  return new Promise((resolvePort) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitPortGone(port, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probeTcp(port, 300))) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const dockerOk = dockerAvailable();
const t = dockerOk ? test : test.skip;

t("docker e2e: container service reaches ready via port probe; cleanup runs docker rm -f", async () => {
  const root = join("/tmp", `vs-setup-docker-${process.pid}`);
  mkdirSync(join(root, "proj"), { recursive: true });
  mkdirSync(join(root, "run"), { recursive: true });
  const port = await freePort();
  const slug = "aiti-vs-docker-e2e";
  try {
    const setup = {
      cleanup: "default",
      launch: [{
        name: "docker-e2e",
        type: "docker",
        image: IMAGE,
        ports: [`${port}:8123`],
        env: { VS_DOCKER_E2E: "1" },
        imageArgs: ["node", "-e", "require('http').createServer((q,s)=>{s.writeHead(200);s.end('ok')}).listen(8123)"],
        ready: { port },
        timeoutMs: 45000,
        cleanPaths: ["${projectDir}/.docker-junk"],
      }],
    };
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(root, "proj", ".docker-junk"), "x");
    const handles = await runEnvironmentSetup(setup, { projectDir: join(root, "proj"), runDir: join(root, "run") }, { emit: () => {}, setupCleanup: "default" });
    assert.equal(handles.services.length, 1);
    assert.equal(handles.services[0].reused, false);
    assert.equal(handles.services[0].container, slug);
    assert.ok(await probeTcp(port, 1000), "container port should serve");
    const { execFileSync: efs } = await import("node:child_process");
    const ps = efs("docker", ["ps", "--filter", `name=${slug}`, "--format", "{{.Names}}"], { stdio: "pipe", timeout: 8000 }).toString().trim();
    assert.equal(ps, slug, "container should be listed while running");
    const summary = await cleanupEnvironment(handles, { emit: () => {} });
    assert.deepEqual(summary.stopped, ["docker-e2e"]);
    assert.equal(summary.cleaned.length, 1, "cleanPaths applied to docker services too");
    const psAfter = efs("docker", ["ps", "-a", "--filter", `name=${slug}`, "--format", "{{.Names}}"], { stdio: "pipe", timeout: 8000 }).toString().trim();
    assert.equal(psAfter, "", "container should be removed after cleanup (--rm + rm -f)");
    assert.ok(await waitPortGone(port));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
