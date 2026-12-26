import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");

test("compacted sessions still get a title from the persisted message count", () => {
  assert.match(
    source,
    /\(sessionStats\?\.userMessages \?\? 0\) > 0 \|\| selectedSession\.messageCount > 0/,
  );
});

test("sessions not yet persisted do not trigger JSONL-dependent auto naming", () => {
  assert.match(
    source,
    /const disabled = !selectedSession \|\| selectedSession\.transient \|\| !hasMessages/,
  );
});

test("once persisted, the session takes the server row through the sidebar reload", () => {
  assert.match(source, /return refreshed \? mergeCatalogRow\(current, refreshed\) : current;/);
  assert.doesNotMatch(source, /hydrateSelectedSession/);
  assert.match(source, /import \{ mergeCatalogRow \} from "\.\/session-catalog-helpers\.ts"/);
});
