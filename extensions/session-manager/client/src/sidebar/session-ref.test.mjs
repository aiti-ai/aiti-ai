/**
 * sessionReferenceToken tests (row menu "Insert into chat").
 *
 * Run: node --experimental-strip-types --test client/src/sidebar/session-ref.test.mjs
 *
 * The host reads tokens with /\[([^\]\r\n]*)\]\(#session:<uuid>\)/ and expands
 * each one into a quoted transcript at send time.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { sessionReferenceToken } = await import("./session-ref.ts");

const HOST_TOKEN_RE = /\[([^\]\r\n]*)\]\(#session:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\)/;

test("writes the token the host expands", () => {
  assert.equal(
    sessionReferenceToken("9f2f0d1a-1111-2222-3333-444455556666", "Upstream merge notes"),
    "[Upstream merge notes](#session:9f2f0d1a-1111-2222-3333-444455556666)",
  );
});

test("flattens whitespace and drops brackets from the link text", () => {
  const token = sessionReferenceToken("9f2f0d1a-1111-2222-3333-444455556666", " line one\nline ] two ");
  assert.equal(token, "[line one line   two](#session:9f2f0d1a-1111-2222-3333-444455556666)");
});

test("keeps the token readable by the host regex", () => {
  const token = sessionReferenceToken("9f2f0d1a-1111-2222-3333-444455556666", "[draft]\nplan\n");
  assert.match(token, HOST_TOKEN_RE);
  assert.doesNotMatch(token, /[\r\n]/);
});

test("falls back to the id's start for an empty title", () => {
  assert.equal(
    sessionReferenceToken("9f2f0d1a-1111-2222-3333-444455556666", "   "),
    "[9f2f0d1a](#session:9f2f0d1a-1111-2222-3333-444455556666)",
  );
});
