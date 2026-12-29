import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const { forgetRequestedCursor, loadOlderHistoryPage, onHistorySentinel } = await import("../lib/chat-lazy-load.ts");

// Mounts the observer effect with the given history state; `reachTop()` is the
// sentinel coming into view, `render(cursor)` the next cursor rendering.
function mount({ hasEarlierMessages, landed = true }) {
  const calls = { visibleCount: 50, loads: [], armed: 0, anchors: 0 };
  const context = {
    scrollContainerRef: { current: { scrollHeight: 4000, scrollTop: 0 } },
    loadingOlderRef: { current: false }, requestedCursorRef: { current: null },
    hasEarlierMessages, historyCursor: "older", session: { id: "a" }, sessionIdRef: { current: "a" }, activeLeafId: "leaf",
    // ChatWindow's armScrollAnchor(): notes the row at the viewport top. The
    // observer only has to ask for it; the row itself is DOM.
    armScrollAnchor: () => { calls.armed += 1; context.armedAnchor = { entryId: "e1000", offset: 24 }; },
    setVisibleCount: (update) => { calls.visibleCount = update(calls.visibleCount); },
    loadContext: (...args) => { calls.loads.push(args); return Promise.resolve(landed ? { oldestEntryId: "oldest" } : undefined); },
  };
  // ChatWindow's loadOlderPage and its sentinel observer, with this render's values.
  context.loadOlderPage = (sid, before, options) => loadOlderHistoryPage(
    context.requestedCursorRef, before, () => context.loadContext(sid, context.activeLeafId, before, options),
  );
  let observed = null;
  const run = () => {
    const { historyCursor } = context;
    observed = (entries) => onHistorySentinel(entries, {
      loadingOlderRef: context.loadingOlderRef,
      captureScrollAnchor: () => { calls.anchors += 1; },
      requestedCursorRef: context.requestedCursorRef,
      hasEarlierMessages: context.hasEarlierMessages,
      historyCursor,
      sessionId: () => context.session?.id ?? context.sessionIdRef.current,
      armScrollAnchor: context.armScrollAnchor,
      setVisibleCount: context.setVisibleCount,
      loadOlderPage: context.loadOlderPage,
    });
  };
  run();
  return {
    calls,
    context,
    // `reports`: what one callback carries, oldest first.
    reachTop: async (reports = [true]) => {
      observed(reports.map((isIntersecting) => ({ isIntersecting })));
      await new Promise((resolve) => setImmediate(resolve));
    },
    render: (cursor) => {
      context.historyCursor = cursor;
      forgetRequestedCursor(context.requestedCursorRef, cursor);
      run();
    },
  };
}

async function reachTop(state) {
  const { calls, context, reachTop: report } = mount(state);
  await report();
  return { ...calls, anchor: context.armedAnchor ?? null };
}

const cursors = (calls) => calls.loads.map((args) => args[2]);

test("with every message loaded, reaching the top widens the window over rows still hidden", async () => {
  assert.deepEqual(await reachTop({ hasEarlierMessages: false }), {
    visibleCount: 100, loads: [], armed: 1, anchors: 0, anchor: { entryId: "e1000", offset: 24 },
  });
});

test("with older history on the server, reaching the top fetches the previous page", async () => {
  const { visibleCount, loads, armed } = await reachTop({ hasEarlierMessages: true });
  assert.equal(visibleCount, 50);
  assert.equal(armed, 1);
  assert.deepEqual(loads.map((args) => [...args]), [["a", "leaf", "older", undefined]]);
});

test("a callback with several reports acts on the last, where the sentinel is now", async () => {
  // A page landed and pushed the sentinel out, and the reader went back to the top at once.
  const back = mount({ hasEarlierMessages: true });
  await back.reachTop([false, true]);
  assert.deepEqual(cursors(back.calls), ["older"]);

  const gone = mount({ hasEarlierMessages: true });
  await gone.reachTop([true, false]);
  assert.deepEqual(cursors(gone.calls), []);
});

test("a report before the next cursor renders does not fetch the landed page again", async () => {
  const chat = mount({ hasEarlierMessages: true });
  await chat.reachTop();
  await chat.reachTop();
  assert.deepEqual(cursors(chat.calls), ["older"]);
  assert.equal(chat.calls.armed, 1);
  chat.render("oldest");
  await chat.reachTop();
  assert.deepEqual(cursors(chat.calls), ["older", "oldest"]);
});

test("a page that did not land, or a cursor a reload brought back, is fetched again", async () => {
  const failed = mount({ hasEarlierMessages: true, landed: false });
  await failed.reachTop();
  await failed.reachTop();
  assert.deepEqual(cursors(failed.calls), ["older", "older"]);

  const reloaded = mount({ hasEarlierMessages: true });
  await reloaded.reachTop();
  reloaded.render("oldest");
  reloaded.render("older");
  await reloaded.reachTop();
  assert.deepEqual(cursors(reloaded.calls), ["older", "older"]);
});

test("the observer is renewed when the sentinel mounts or the window grows", () => {
  // Fork regression pin, kept as a source-grep: the sentinel effect must re-run when
  // the sentinel mounts later and while the window still grows (new pages keep the
  // sentinel in view), and the sentinel div must wire itself via setSentinel.
  const sourceText = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
  assert.match(sourceText, /\}, \[sentinel, visibleCount, historyCursor, hasEarlierMessages, sideHistory\.collapsed, session, loadOlderPage, sessionIdRef, scrollContainerRef, armScrollAnchor\]\);/,
    "the observer effect depends on sentinel and visibleCount");
  assert.match(sourceText, /<div ref=\{setSentinel\}/);
});

test("an older page holds the reader's row before paint and while it settles", () => {
  // Fork rows off screen keep an estimated 160px height, so the scroll height is
  // not final when a page lands (#2046 could not be taken as upstream wrote it):
  // the window growth and the restore are layout effects, the restore anchors on
  // the row, and a resize observer on the rows wrapper holds that row while the
  // estimates above it resolve.
  const sourceText = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
  assert.match(sourceText, /useLayoutEffect\(\(\) => \{\s*setVisibleCount\(\(current\) => Math\.max\(current, messages\.length\)\);/, "the window catch-up runs before paint");
  assert.match(sourceText, /useLayoutEffect\(\(\) => \{\s*applyScrollAnchor\(\);/, "the landing restore runs before paint");
  assert.match(sourceText, /restoreAnchorScrollTop\(/);
  assert.match(sourceText, /new ResizeObserver\(\(\) => applyScrollAnchor\(\)\)/);
  assert.match(sourceText, /container\.addEventListener\("scroll", track, \{ passive: true \}\)/);
});
