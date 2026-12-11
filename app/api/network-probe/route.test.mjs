import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route.ts");

function post(headers = { host: "localhost" }) {
  return POST(new Request("http://localhost/api/network-probe", { method: "POST", headers }));
}

test("POST probes the server's uplink now and reports the round", async () => {
  const uplink = http.createServer((_req, res) => {
    res.writeHead(204);
    res.end();
  });
  await new Promise((resolve) => uplink.listen(0, "127.0.0.1", resolve));
  const { port } = /** @type {import("node:net").AddressInfo} */ (uplink.address());
  const previous = process.env.PIWEB_NETWORK_PROBE_URL;
  process.env.PIWEB_NETWORK_PROBE_URL = `http://127.0.0.1:${port}/generate_204`;
  try {
    const response = await post();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { state: "online" });
  } finally {
    if (previous === undefined) delete process.env.PIWEB_NETWORK_PROBE_URL;
    else process.env.PIWEB_NETWORK_PROBE_URL = previous;
    uplink.closeAllConnections?.();
    await new Promise((resolve) => uplink.close(resolve));
  }
});

test("POST refuses a cross-site caller", async () => {
  const response = await post({ host: "localhost", origin: "http://evil.example" });
  assert.equal(response.status, 403);
});
