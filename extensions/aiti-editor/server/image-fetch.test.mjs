/**
 * image-fetch SSRF guard: private/reserved address classification.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-editor/server/image-fetch.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { isPrivateAddress } = await import("./image-fetch.ts");

test("blocks loopback, private, link-local and reserved IPv4", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.5.5", "10.203.10.\2", "169.254.1.1", "0.0.0.0", "100.64.1.1", "224.0.0.1", "255.255.255.255", "192.0.2.1", "198.18.0.1", "203.0.113.9"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test("allows public IPv4", () => {
  for (const ip of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "140.82.112.3"]) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test("blocks loopback, ULA, link-local and multicast IPv6", () => {
  for (const ip of ["::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.203.10.\2", "2002:c0a8:0101::1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test("blocks IPv6 with an embedded private IPv4 in non-canonical forms", () => {
  for (const ip of ["0:0:0:0:0:ffff:127.0.0.1", "0:0:0:0:0:ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "::7f00:1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test("allows public IPv6 and mapped public IPv4", () => {
  for (const ip of ["2606:4700:4700::1111", "::ffff:8.8.8.8", "0:0:0:0:0:ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::"]) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test("non-IP input is treated as unsafe", () => {
  assert.equal(isPrivateAddress("example.com"), true);
  assert.equal(isPrivateAddress(""), true);
});
