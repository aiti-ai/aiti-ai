import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findInstance,
  instanceUrl,
  instancesFileIn,
  readInstances,
  removeInstance,
  slugId,
  upsertInstance,
  validateInstance,
  writeInstances,
} from "../src/instances.mjs";

const DIR = mkdtempSync(join(tmpdir(), "pi-web-instances-"));
const home = "/home/u";

test("a missing or corrupt file reads as an empty list; invalid entries are dropped", () => {
  assert.deepEqual(readInstances(join(DIR, "none.json")).instances, []);
  const file = join(DIR, "mixed.json");
  writeInstances(file, {
    instances: [
      { id: "ok", name: "ok", kind: "local", port: 30141, cwd: home, basePath: "", runtime: "auto" },
      { id: "bad", name: "bad", kind: "local", port: 99999 },
    ],
  });
  assert.deepEqual(readInstances(file).instances.map((entry) => entry.id), ["ok"]);
});

test("the temp file is per launcher (atomic publish)", () => {
  const written = [];
  writeInstances(join(DIR, "tmp.json"), { instances: [] }, { write: (path) => written.push(path), rename: () => {}, mkdir: () => {}, pid: 4321 });
  assert.ok(written[0].endsWith("tmp.json.4321.tmp"));
});

test("local entries: port, absolute cwd, basePath and runtime are validated and normalized", () => {
  const ok = validateInstance({ name: "Dev", port: "30142", basePath: "dev/", cwd: "/srv/app" }, { home });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.instance, { id: "dev", name: "Dev", kind: "local", port: 30142, cwd: "/srv/app", basePath: "/dev", runtime: "auto" });
  const defaults = validateInstance({ name: "x", port: 1 }, { home }).instance;
  assert.equal(defaults.cwd, home, "cwd defaults to the user's home");
  assert.equal(defaults.basePath, "");
  assert.equal(validateInstance({ name: "x", port: 1, basePath: "/" }, { home }).instance.basePath, "", "a lone slash is the root");
  const errors = validateInstance({ port: 0, cwd: "relative", runtime: "deno", basePath: "a b" }, { home }).errors;
  assert.equal(errors.length, 5, errors.join("; "));
  assert.match(errors.join("; "), /name is required/);
  assert.match(errors.join("; "), /port must be/);
  assert.match(errors.join("; "), /cwd must be an absolute path/);
  assert.match(errors.join("; "), /runtime must be/);
  assert.match(errors.join("; "), /basePath must be/);
});

test("remote entries only need an http(s) address", () => {
  assert.deepEqual(validateInstance({ name: "lab", kind: "remote", url: "https://pi.example.com" }).instance, {
    id: "lab",
    name: "lab",
    kind: "remote",
    url: "https://pi.example.com/",
  });
  assert.match(validateInstance({ name: "lab", kind: "remote", url: "ftp://x" }).errors.join("; "), /http\(s\)/);
  assert.match(validateInstance({ name: "lab", kind: "remote" }).errors.join("; "), /url is required/);
  assert.match(validateInstance({ name: "x", kind: "cloud" }).errors.join("; "), /kind must be/);
});

test("ids are slugs, made unique, and stable when an entry is edited", () => {
  assert.equal(slugId("开发 实例 Dev!"), "dev");
  assert.equal(slugId("dev", ["dev"]), "dev-2");
  const file = join(DIR, "ids.json");
  const first = upsertInstance(file, { name: "dev", port: 1 }, { home });
  const second = upsertInstance(file, { name: "dev", port: 2 }, { home });
  assert.equal(first.instance.id, "dev");
  assert.equal(second.instance.id, "dev-2");
  const edited = upsertInstance(file, { name: "renamed", port: 3 }, { id: "dev-2", home });
  assert.equal(edited.instance.id, "dev-2", "the id does not follow the name");
  assert.equal(edited.created, false);
  assert.equal(findInstance(file, "dev-2").name, "renamed");
  assert.equal(removeInstance(file, "dev-2"), true);
  assert.equal(removeInstance(file, "dev-2"), false);
  assert.equal(findInstance(file, "dev-2"), null);
});

test("urls: local entries get loopback plus basePath, remote entries are used as given", () => {
  assert.equal(instanceUrl({ kind: "local", port: 30141 }), "http://127.0.0.1:30141/");
  assert.equal(instanceUrl({ kind: "local", port: 30142, basePath: "/dev" }), "http://127.0.0.1:30142/dev/");
  assert.equal(instanceUrl({ kind: "remote", url: "https://pi.example.com/x/" }), "https://pi.example.com/x/");
  assert.equal(instancesFileIn("/s"), join("/s", "instances.json"));
});
