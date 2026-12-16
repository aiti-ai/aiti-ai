/**
 * agent-capabilities vocabulary — pure-data checks only.
 *
 * Run: node --experimental-strip-types --test extensions/_shared/agent-capabilities.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
	AGENT_CAPABILITY_KEYS,
	CAPABILITY_TO_HANDLE_METHOD,
	LEGACY_CAPABILITY_KEYS,
} from "./agent-capabilities.ts";

test("capability keys are unique", () => {
	assert.equal(new Set(AGENT_CAPABILITY_KEYS).size, AGENT_CAPABILITY_KEYS.length);
});

test("every key has a method mapping (possibly empty)", () => {
	const missing = AGENT_CAPABILITY_KEYS.filter((key) => !(key in CAPABILITY_TO_HANDLE_METHOD));
	assert.deepEqual(missing, []);
	const extra = Object.keys(CAPABILITY_TO_HANDLE_METHOD).filter(
		(key) => !AGENT_CAPABILITY_KEYS.includes(key),
	);
	assert.deepEqual(extra, []);
});

test("legacy keys are part of the vocabulary", () => {
	for (const key of LEGACY_CAPABILITY_KEYS) assert.ok(AGENT_CAPABILITY_KEYS.includes(key), key);
});

test("non-capability keys stay out of the vocabulary", () => {
	// prompt/abort are mandatory handle methods; windowsHide is a spawn option.
	for (const key of ["prompt", "abort", "windowsHide", "argumentCompletions"]) {
		assert.equal(AGENT_CAPABILITY_KEYS.includes(key), false, key);
	}
});
