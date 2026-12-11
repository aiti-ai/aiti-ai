/**
 * search-history-categories tests — every category is a safe, unique host-KV slug.
 *
 * Run: node --test extensions/_shared/search-history-categories.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { SEARCH_HISTORY_CATEGORIES } = await import("./search-history-categories.ts");

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;

test("every category is a valid host KV slug", () => {
  for (const [key, category] of Object.entries(SEARCH_HISTORY_CATEGORIES)) {
    assert.match(category, SLUG, `${key} -> ${category}`);
  }
});

test("categories are unique (two boxes sharing one is an explicit decision, not a typo)", () => {
  const values = Object.values(SEARCH_HISTORY_CATEGORIES);
  assert.equal(new Set(values).size, values.length);
});

test("the session-list family shares one category, leaving the per-box domains separate", () => {
  assert.equal(SEARCH_HISTORY_CATEGORIES.session, "session.search-history");
  assert.notEqual(SEARCH_HISTORY_CATEGORIES.sessionViewer, SEARCH_HISTORY_CATEGORIES.session);
  assert.notEqual(SEARCH_HISTORY_CATEGORIES.sessionTags, SEARCH_HISTORY_CATEGORIES.session);
  assert.notEqual(SEARCH_HISTORY_CATEGORIES.sessionWorkspaces, SEARCH_HISTORY_CATEGORIES.session);
});
