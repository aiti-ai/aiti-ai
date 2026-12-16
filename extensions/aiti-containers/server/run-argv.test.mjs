/**
 * run-argv tests: the shared argv builder (server-side execution + client-side live preview read the
 * same module). Covers the advanced run-form fields added for cross-extension presets (volumes,
 * --env-file, --add-host, --restart, bound publish IP) and the reject-not-sanitize policy.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";

const homeDir = () => homedir();
import { buildRunArgs, formatArgv, isIpv4 } from "./run-argv.ts";

test("full OnlyOffice-shaped argv keeps the documented flag order", () => {
  const r = buildRunArgs(
    {
      reference: "onlyoffice/documentserver",
      name: "aiti-onlyoffice",
      ports: [{ ip: "127.0.0.1", host: 8802, container: 80 }],
      envFile: join(homeDir(), ".pi", "web", "data", "aiti-onlyoffice", "config", "container.env"),
      env: ["TZ=UTC"],
      volumes: ["aiti-onlyoffice-data:/var/www/onlyoffice/Data", "aiti-onlyoffice-log:/var/log/onlyoffice"],
      addHosts: ["host.docker.internal:host-gateway"],
      restart: "unless-stopped",
    },
    { interactive: false, defaultRm: false },
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.argv, [
    "run", "-d",
    "--restart", "unless-stopped",
    "--name", "aiti-onlyoffice",
    "-p", "127.0.0.1:8802:80",
    "--env-file", join(homeDir(), ".pi", "web", "data", "aiti-onlyoffice", "config", "container.env"),
    "-e", "TZ=UTC",
    "-v", "aiti-onlyoffice-data:/var/www/onlyoffice/Data",
    "-v", "aiti-onlyoffice-log:/var/log/onlyoffice",
    "--add-host", "host.docker.internal:host-gateway",
    "onlyoffice/documentserver",
  ]);
});

test("ports: bound IP is IPv4-literal only, host:container required", () => {
  assert.equal(buildRunArgs({ reference: "nginx", ports: [{ ip: "127.0.0.1", host: 80, container: 80 }] }, {}).argv.at(-2), "127.0.0.1:80:80");
  // A container-only publish (`-p 80`, random host port) is deliberately not offered by the form.
  assert.equal(buildRunArgs({ reference: "nginx", ports: [{ container: 80 }] }, {}).ok, false);
  assert.equal(buildRunArgs({ reference: "nginx", ports: [{ ip: "localhost", host: 80, container: 80 }] }, {}).ok, false);
  assert.equal(buildRunArgs({ reference: "nginx", ports: [{ ip: "evil;rm -rf /", host: 80, container: 80 }] }, {}).ok, false);
});

test("env-file must be an absolute path", () => {
  assert.equal(buildRunArgs({ reference: "nginx", envFile: "container.env" }, {}).ok, false);
  assert.equal(buildRunArgs({ reference: "nginx", envFile: "~/x.env" }, {}).ok, false);
  assert.equal(buildRunArgs({ reference: "nginx", envFile: "/run/secrets/x" }, {}).ok, true);
});

test("volumes are source:target[:ro] — no bare target, no control chars, no flags", () => {
  assert.equal(buildRunArgs({ reference: "nginx", volumes: ["data:/data"] }, {}).ok, true);
  assert.equal(buildRunArgs({ reference: "nginx", volumes: ["/host/data:/data:ro"] }, {}).ok, true);
  for (const bad of ["/data", ":/data", "data:/data\nx", "--privileged:/data", "data:/data:rwx"]) {
    assert.equal(buildRunArgs({ reference: "nginx", volumes: [bad] }, {}).ok, false, bad);
  }
});

test("add-host accepts host:ip and the host-gateway sentinel only", () => {
  assert.equal(buildRunArgs({ reference: "nginx", addHosts: ["host.docker.internal:host-gateway"] }, {}).ok, true);
  assert.equal(buildRunArgs({ reference: "nginx", addHosts: ["db:10.0.0.5"] }, {}).ok, true);
  for (const bad of ["db", "db:not-an-ip", ":10.0.0.5", "d b:10.0.0.5"]) {
    assert.equal(buildRunArgs({ reference: "nginx", addHosts: [bad] }, {}).ok, false, bad);
  }
});

test("restart is an enum, unknown values are rejected", () => {
  for (const ok of ["no", "always", "unless-stopped", "on-failure"]) {
    assert.equal(buildRunArgs({ reference: "nginx", restart: ok }, {}).ok, true, ok);
  }
  assert.equal(buildRunArgs({ reference: "nginx", restart: "sometimes" }, {}).ok, false);
});

test("caps: ports / volumes / addHosts ≤ 20, env ≤ 50", () => {
  const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  assert.equal(buildRunArgs({ reference: "nginx", ports: many(20, (i) => ({ host: 8000 + i, container: 80 })) }, {}).ok, true);
  assert.equal(buildRunArgs({ reference: "nginx", ports: many(21, (i) => ({ host: 8000 + i, container: 80 })) }, {}).ok, false);
  assert.equal(buildRunArgs({ reference: "nginx", volumes: many(21, (i) => `v${i}:/d${i}`) }, {}).ok, false);
  assert.equal(buildRunArgs({ reference: "nginx", addHosts: many(21, (i) => `h${i}:10.0.0.${i}`) }, {}).ok, false);
  assert.equal(buildRunArgs({ reference: "nginx", env: many(51, (i) => `K${i}=v`) }, {}).ok, false);
});

test("formatArgv quotes only what needs quoting (display parity with execution)", () => {
  assert.equal(formatArgv("docker", ["run", "-d", "nginx:alpine"]), "docker run -d nginx:alpine");
  assert.equal(formatArgv("docker", ["run", "-e", "A=b c"]), 'docker run -e "A=b c"');
});

test("isIpv4 accepts dotted quads only", () => {
  assert.equal(isIpv4("127.0.0.1"), true);
  assert.equal(isIpv4("::1"), false);
  assert.equal(isIpv4("127.0.0.1:80"), false);
  assert.equal(isIpv4("1.2.3"), false);
});
