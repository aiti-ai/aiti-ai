import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { loadPiSdkInternals } = await jiti.import("./pi-sdk-internals.ts");
const {
  createPiWebMcpTransportFactory,
  findWebPasswordField,
  findWebPasswordReference,
  resolvedConfigValues,
  isChromeDevtoolsMcpSpawn,
  mergeChromeDevtoolsArgs,
} = await jiti.import("./mcp-transport.ts");

const FIXTURE = fileURLToPath(new URL("./__fixtures__/mcp-env-server.mjs", import.meta.url));

const internals = await loadPiSdkInternals();
assert.equal(internals.ok, true, internals.reason);

const HOST_ENVIRONMENT = {
  PI_WEB_PASSWORD: "web-password",
  PORT: "30141",
  NODE_ENV: "production",
  NEXT_TEST: "1",
  PI_WEB_TEST_REFERENCED: "referenced-value",
  PI_WEB_TEST_INHERITED: "inherited-value",
};

async function withHostEnvironment(run) {
  const previous = Object.fromEntries(Object.keys(HOST_ENVIRONMENT).map((name) => [name, process.env[name]]));
  Object.assign(process.env, HOST_ENVIRONMENT);
  try {
    return await run();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function stdioEntry(config = {}) {
  return { name: "env-fixture", config: { command: process.execPath, args: [FIXTURE], ...config }, source: "test" };
}

// Created before any test changes process.env: the factory must read the
// environment when a server starts, not when the factory is made.
const piWebFactory = createPiWebMcpTransportFactory(internals);

/** A connection through pi-web's factory, recording the transports it builds. */
function connect(entry, factory = piWebFactory) {
  const transports = [];
  const connection = new internals.McpServerConnection({
    entry,
    cwd: tmpdir(),
    createTransport: (...args) => {
      const transport = factory(...args);
      transports.push(transport);
      return transport;
    },
    credentials: new internals.McpOAuthCredentialStore(),
    onTools: () => {},
  });
  return { connection, transports };
}

async function callTool(connection, name, args) {
  const result = await connection.callTool(name, args, {});
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent;
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function waitUntilExited(pid) {
  for (let attempt = 0; attempt < 100 && isRunning(pid); attempt++) await delay(50);
  return !isRunning(pid);
}

test("stdio servers start without the variables that configure or guard pi-web", async () => {
  await withHostEnvironment(async () => {
    const { connection, transports } = connect(stdioEntry({
      env: {
        FROM_CONFIG: "literal-value",
        FROM_REFERENCE: "${PI_WEB_TEST_REFERENCED}",
        FROM_COMMAND: "!echo command-value",
        ESCAPED: "$${PI_WEB_TEST_REFERENCED}",
      },
    }));
    try {
      await connection.getClient();
      assert.equal(connection.state, "connected");
      assert.ok(connection.tools.some((tool) => tool.name === "env_has"));

      for (const name of ["PI_WEB_PASSWORD", "PORT", "NODE_ENV", "NEXT_TEST"]) {
        assert.deepEqual(await callTool(connection, "env_has", { name }), { has: false }, `${name} reached the server`);
      }
      assert.deepEqual(await callTool(connection, "env_get", { name: "PI_WEB_TEST_INHERITED" }), { value: "inherited-value" });
      assert.deepEqual(await callTool(connection, "env_get", { name: "FROM_CONFIG" }), { value: "literal-value" });
      assert.deepEqual(await callTool(connection, "env_get", { name: "FROM_REFERENCE" }), { value: "referenced-value" });
      assert.deepEqual(await callTool(connection, "env_get", { name: "FROM_COMMAND" }), { value: "command-value" });
      assert.deepEqual(await callTool(connection, "env_get", { name: "ESCAPED" }), { value: "${PI_WEB_TEST_REFERENCED}" });

      assert.equal(transports.length, 1);
      assert.ok(transports[0] instanceof internals.StdioTransport);
      assert.equal(transports[0].options.inheritEnv, false);
    } finally {
      await connection.close();
    }
  });
});

test("per-session display env reaches stdio servers; an entry's own env wins", async () => {
  const factory = createPiWebMcpTransportFactory(internals, {
    displayEnvironment: () => ({ DISPLAY: ":200", WAYLAND_DISPLAY: "", XAUTHORITY: "/tmp/ui-env-200/Xauthority" }),
  });
  const inherited = connect(stdioEntry(), factory);
  try {
    await inherited.connection.getClient();
    assert.deepEqual(await callTool(inherited.connection, "env_get", { name: "DISPLAY" }), { value: ":200" });
    assert.deepEqual(await callTool(inherited.connection, "env_get", { name: "XAUTHORITY" }), { value: "/tmp/ui-env-200/Xauthority" });
    assert.deepEqual(await callTool(inherited.connection, "env_has", { name: "WAYLAND_DISPLAY" }), { has: false });
  } finally {
    await inherited.connection.close();
  }

  const configured = connect(stdioEntry({ env: { DISPLAY: "literal:9" } }), factory);
  try {
    await configured.connection.getClient();
    assert.deepEqual(await callTool(configured.connection, "env_get", { name: "DISPLAY" }), { value: "literal:9" });
  } finally {
    await configured.connection.close();
  }
});

test("a stdio server's stderr reaches the connection error", async () => {
  // McpServerConnection keeps stderr only from instances of the StdioTransport
  // class runtime.js imports, so a second copy of pi-mcp loses it.
  const { connection } = connect(stdioEntry({ env: { PI_WEB_FIXTURE_FAIL: "fixture cannot start" } }));
  try {
    await assert.rejects(connection.getClient(), /failed to connect: [^]*fixture cannot start/);
    assert.equal(connection.state, "failed");
    assert.match(connection.error, /fixture cannot start/);
  } finally {
    await connection.close();
  }
});

test("closing the connection ends the server and the processes it started", { skip: process.platform === "win32" }, async () => {
  const { connection, transports } = connect(stdioEntry());
  let serverPid;
  let childPid;
  try {
    await connection.getClient();
    serverPid = transports[0].pid;
    ({ pid: childPid } = await callTool(connection, "spawn_child", {}));
    assert.ok(isRunning(serverPid));
    assert.ok(isRunning(childPid));
  } finally {
    await connection.close();
  }
  assert.ok(await waitUntilExited(serverPid), `server ${serverPid} is still running`);
  assert.ok(await waitUntilExited(childPid), `child ${childPid} is still running`);
});

test("an entry's own env applies on top of the sanitized environment", () => {
  const factory = createPiWebMcpTransportFactory(internals, {
    baseEnvironment: {
      PI_WEB_PASSWORD: "web-password",
      PORT: "30141",
      NODE_ENV: "production",
      NEXT_RUNTIME: "nodejs",
      HOME: "/home/pi",
    },
    platform: "linux",
  });
  const transport = factory(stdioEntry({ env: { NODE_ENV: "development", TOKEN: "literal" } }), "/work", undefined);
  assert.deepEqual(transport.options.env, { HOME: "/home/pi", NODE_ENV: "development", TOKEN: "literal" });
  assert.equal(transport.options.inheritEnv, false);
});

test("on Windows, names match whatever their casing", () => {
  const factory = createPiWebMcpTransportFactory(internals, {
    baseEnvironment: { Path: "C:\\bin", Pi_Web_Password: "web-password", Port: "30141", SystemRoot: "C:\\Windows" },
    platform: "win32",
  });
  const transport = factory(stdioEntry({ env: { PATH: "D:\\tools" } }), "C:\\work", undefined);
  assert.deepEqual(transport.options.env, { SystemRoot: "C:\\Windows", PATH: "D:\\tools" });
});

test("stdio transports keep every option the SDK's transport passes", () => {
  const entry = stdioEntry({ command: "~/bin/server", args: ["~/data", "--flag"], cwd: "sub", env: { TOKEN: "literal" } });
  const sdkTransport = internals.createDefaultTransport(entry, "/work", undefined);
  const transport = createPiWebMcpTransportFactory(internals)(entry, "/work", undefined);

  assert.ok(transport instanceof internals.StdioTransport);
  assert.notEqual(transport, sdkTransport);
  assert.equal(transport.pid, undefined);
  const { env, inheritEnv, ...options } = transport.options;
  assert.deepEqual({ ...options, env: sdkTransport.options.env }, sdkTransport.options);
  assert.equal(inheritEnv, false);
  assert.equal(env.TOKEN, "literal");
});

test("HTTP servers use the SDK's transport unchanged", async () => {
  await withHostEnvironment(() => {
    const entry = {
      name: "remote",
      config: { url: "https://mcp.example.com/mcp", headers: { "X-Reference": "${PI_WEB_TEST_REFERENCED}" } },
      source: "test",
    };
    const authProvider = { token: async () => "token" };
    const sdkTransport = internals.createDefaultTransport(entry, "/work", authProvider);
    const transport = createPiWebMcpTransportFactory(internals)(entry, "/work", authProvider);

    assert.equal(transport.constructor, sdkTransport.constructor);
    assert.ok(!(transport instanceof internals.StdioTransport));
    assert.deepEqual(transport.options, sdkTransport.options);
    assert.deepEqual(transport.options.headers, { "X-Reference": "referenced-value" });
    assert.equal(transport.options.authProvider, authProvider);
  });
});

test("refuses entries whose resolved values reference PI_WEB_PASSWORD", () => {
  const refused = [
    [stdioEntry({ env: { TOKEN: "${PI_WEB_PASSWORD}" } }), 'env "TOKEN"'],
    [stdioEntry({ env: { TOKEN: "$PI_WEB_PASSWORD" } }), 'env "TOKEN"'],
    [stdioEntry({ env: { OTHER: "x", TOKEN: "Bearer ${PI_WEB_PASSWORD}" } }), 'env "TOKEN"'],
    [stdioEntry({ env: { TOKEN: "${pi_web_password}" } }), 'env "TOKEN"'],
    [stdioEntry({ env: { TOKEN: "!printenv PI_WEB_PASSWORD" } }), 'env "TOKEN"'],
    [
      { name: "remote", config: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer $PI_WEB_PASSWORD" } }, source: "test" },
      'header "Authorization"',
    ],
    [
      { name: "remote", config: { url: "https://mcp.example.com/mcp", oauth: { clientId: "id", clientSecret: "${PI_WEB_PASSWORD}" } }, source: "test" },
      "oauth.clientSecret",
    ],
  ];
  let sdkCalls = 0;
  const factory = createPiWebMcpTransportFactory({
    ...internals,
    createDefaultTransport: (...args) => {
      sdkCalls++;
      return internals.createDefaultTransport(...args);
    },
  });
  for (const [entry, field] of refused) {
    assert.equal(findWebPasswordReference(entry.config, internals), field);
    assert.throws(
      () => factory(entry, "/work", undefined),
      new RegExp(`MCP server "${entry.name}" ${field} references PI_WEB_PASSWORD`),
    );
  }
  // Refused before the SDK resolves anything, so no `!command` ran.
  assert.equal(sdkCalls, 0);

  for (const value of ["$${PI_WEB_PASSWORD}", "${PI_WEB_PASSWORD_HINT}", "literal PI_WEB_PASSWORD"]) {
    assert.equal(findWebPasswordReference({ command: "server", env: { TOKEN: value } }, internals), undefined, value);
  }
});

test("a refused entry fails to connect without starting a process", async () => {
  await withHostEnvironment(async () => {
    const { connection, transports } = connect(stdioEntry({ env: { TOKEN: "${PI_WEB_PASSWORD}" } }));
    try {
      await assert.rejects(connection.getClient(), /references PI_WEB_PASSWORD/);
      assert.equal(connection.state, "failed");
      assert.equal(transports.length, 0);
    } finally {
      await connection.close();
    }
  });
});

test("never falls back to a transport pi-web did not sanitize", () => {
  const notStdio = createPiWebMcpTransportFactory({ ...internals, createDefaultTransport: () => ({}) });
  assert.throws(() => notStdio(stdioEntry(), "/work", undefined), /the SDK did not create a stdio transport/);

  const extraEnvironment = createPiWebMcpTransportFactory({
    ...internals,
    createDefaultTransport: () => new internals.StdioTransport({ command: "server", env: { HOME: "/home/pi" } }),
  });
  assert.throws(
    () => extraEnvironment(stdioEntry(), "/work", undefined),
    /the SDK set environment variable HOME, which its config does not declare/,
  );
});

test("the values pi resolves are walked as the transport walks them, on unvalidated entries too", () => {
  assert.deepEqual(resolvedConfigValues({ command: "server", env: { A: "1", B: 2, C: "${C}" }, headers: { H: "ignored" } }), [
    { kind: "env", name: "A", value: "1" },
    { kind: "env", name: "C", value: "${C}" },
  ]);
  assert.deepEqual(
    resolvedConfigValues({ url: "https://x.example/mcp", env: { A: "ignored" }, headers: { H: "v" }, oauth: { clientSecret: "s" } }),
    [{ kind: "header", name: "H", value: "v" }, { kind: "oauth-client-secret", value: "s" }],
  );
  for (const config of [null, "string", [], { env: "not a map" }, { url: 1, headers: ["x"], oauth: "x" }]) {
    assert.deepEqual(resolvedConfigValues(config), [], JSON.stringify(config));
  }
  assert.deepEqual(
    findWebPasswordField({ url: "https://x.example/mcp", oauth: { clientSecret: "!pass show $PI_WEB_PASSWORD" } }, internals),
    { kind: "oauth-client-secret" },
  );
  assert.deepEqual(findWebPasswordField({ command: "s", env: { X: 5, Y: "${pi_web_password}" } }, internals), { kind: "env", name: "Y" });
});

test("chrome-devtools-mcp spawn detection matches the package token only", () => {
  assert.equal(isChromeDevtoolsMcpSpawn({ command: "chrome-devtools-mcp" }), true);
  assert.equal(isChromeDevtoolsMcpSpawn({ command: "npx", args: ["-y", "chrome-devtools-mcp@latest", "--isolated"] }), true);
  assert.equal(isChromeDevtoolsMcpSpawn({ command: "/usr/local/bin/chrome-devtools-mcp" }), true);
  assert.equal(isChromeDevtoolsMcpSpawn({ command: "bunx", args: ["chrome-devtools-mcp"] }), true);
  assert.equal(isChromeDevtoolsMcpSpawn({ command: "node", args: ["server.js", "--package", "chrome-devtools-mcp-docs"] }), false);
  assert.equal(isChromeDevtoolsMcpSpawn({ command: "npx", args: ["-y", "playwright-mcp"] }), false);
  assert.equal(isChromeDevtoolsMcpSpawn({ command: "my-chrome-devtools-mcp-wrapper" }), false);
});

test("mergeChromeDevtoolsArgs: appends, dedupes, and explicit user flags win", () => {
  // Plain append of executable + headless.
  assert.deepEqual(mergeChromeDevtoolsArgs(["--isolated"], ["--headless", "--executablePath", "/opt/chrome"]),
    ["--isolated", "--headless", "--executablePath", "/opt/chrome"]);
  // Existing value: no duplicate executable (same path already present).
  assert.deepEqual(mergeChromeDevtoolsArgs(["--executablePath", "/opt/chrome"], ["--executablePath", "/opt/chrome", "--headless"]),
    ["--executablePath", "/opt/chrome", "--headless"]);
  // Explicit executable-ish flag in the user's argv: browser args skipped, headless still applied.
  assert.deepEqual(mergeChromeDevtoolsArgs(["--channel", "canary"], ["--headless", "--executablePath", "/opt/chrome"]),
    ["--channel", "canary", "--headless"]);
  assert.deepEqual(mergeChromeDevtoolsArgs(["--executablePath=/mine"], ["--headless", "--executablePath", "/opt/chrome"]),
    ["--executablePath=/mine", "--headless"]);
  // Explicit headless flag: browser executable still appended.
  assert.deepEqual(mergeChromeDevtoolsArgs(["--no-headless"], ["--headless", "--executablePath", "/opt/chrome"]),
    ["--no-headless", "--executablePath", "/opt/chrome"]);
  // Inline value form of executablePath also counts as explicit; nothing added → undefined.
  assert.equal(mergeChromeDevtoolsArgs(["--browserUrl", "http://127.0.0.1:9222"], ["--executablePath", "/opt/chrome"]),
    undefined);
  // Nothing to add: undefined keeps the original array.
  assert.equal(mergeChromeDevtoolsArgs(["--isolated"], []), undefined);
});

test("browser spawn args reach only chrome-devtools-mcp stdio servers", () => {
  const factory = createPiWebMcpTransportFactory(internals, {
    browserSpawnArgs: () => ["--headless", "--executablePath", "/opt/chrome"],
  });
  const cdt = factory(
    { name: "cdt", config: { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"], source: "test" }, source: "test" },
    "/work", undefined,
  );
  assert.deepEqual(cdt.options.args, ["-y", "chrome-devtools-mcp@latest", "--headless", "--executablePath", "/opt/chrome"]);

  const other = factory(stdioEntry({ args: ["--flag"] }), "/work", undefined);
  assert.deepEqual(other.options.args, ["--flag"]);
});
