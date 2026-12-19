import assert from "node:assert/strict";
import test from "node:test";
import { isLoopbackUrl, waitUntilReachable } from "../src/profiles.mjs";





test("loopback detection covers the hosts the shell grants capabilities to", () => {
  for (const url of ["http://127.0.0.1:1/", "http://localhost:2/", "http://[::1]:3/"]) {
    assert.equal(isLoopbackUrl(url), true, url);
  }
  assert.equal(isLoopbackUrl("https://pi.example.com/"), false);
  assert.equal(isLoopbackUrl("http://203.0.113.5:3002/"), false);
});

test("waitUntilReachable picks the first reachable candidate (timeless via injected sleep)", async () => {
  // Port 0 is never assigned by the probe target URLs, so both probes fail unless
  // the URL is one we spin up below.
  const { createServer } = await import("node:http");
  const server = createServer((_req, res) => res.end("ok"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const reached = await waitUntilReachable(
      [
        { profile: "dev", url: "http://127.0.0.1:9/" },
        { profile: "prod", url: `http://127.0.0.1:${port}/` },
      ],
      { waitMs: 2000, intervalMs: 10, sleep: () => Promise.resolve() },
    );
    assert.equal(reached.profile, "prod");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("waitUntilReachable gives up after the deadline", async () => {
  let ticks = 0;
  await assert.rejects(
    waitUntilReachable([{ profile: "dev", url: "http://127.0.0.1:9/" }], {
      waitMs: 100,
      intervalMs: 10,
      sleep: () => {
        ticks += 1;
        return Promise.resolve();
      },
    }),
    /no reachable instance/,
  );
  assert.ok(ticks > 0);
});
