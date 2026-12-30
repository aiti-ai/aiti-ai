import assert from "node:assert/strict";
import test from "node:test";
import {
  STOP_CONFIRM_WINDOW_MS,
  cancelStopConfirm,
  getStopConfirmMode,
  isStopConfirmArmed,
  pressStopKey,
  setStopConfirmMode,
  subscribeStopConfirmArmed,
  subscribeStopConfirmMode,
} from "./stop-confirm.ts";

// No `window` in node: the mode reads fall back to "double", and
// `setStopConfirmMode` skips storage but still notifies subscribers.

test("default mode is double; a press opens the window and the next one stops", (t) => {
  assert.equal(getStopConfirmMode(), "double");
  t_cleanup(t);
  assert.equal(pressStopKey(), false);
  assert.equal(isStopConfirmArmed(), true);
  assert.equal(pressStopKey(), true);
  assert.equal(isStopConfirmArmed(), false);
});

function t_cleanup(t) {
  t.after(() => cancelStopConfirm());
}

test("any other key press (cancel) closes the window: the next press is a first press again", (t) => {
  t_cleanup(t);
  assert.equal(pressStopKey(), false);
  cancelStopConfirm();
  assert.equal(isStopConfirmArmed(), false);
  assert.equal(pressStopKey(), false);
  assert.equal(isStopConfirmArmed(), true);
});

test("the window expires on its own and tells its subscribers", async (t) => {
  t_cleanup(t);
  const events = [];
  const unsubscribe = subscribeStopConfirmArmed(() => events.push(isStopConfirmArmed()));
  t.after(unsubscribe);
  assert.equal(pressStopKey(), false);
  await new Promise((resolve) => setTimeout(resolve, STOP_CONFIRM_WINDOW_MS + 100));
  assert.equal(isStopConfirmArmed(), false);
  assert.deepEqual(events, [true, false]);
});

test("single mode (Settings > Chat off) stops on the first press and never arms", (t) => {
  t_cleanup(t);
  setStopConfirmMode("single");
  assert.equal(getStopConfirmMode(), "single");
  assert.equal(pressStopKey(), true);
  assert.equal(isStopConfirmArmed(), false);
  setStopConfirmMode("double");
});

test("a mode change notifies its subscribers", (t) => {
  const modes = [];
  const unsubscribe = subscribeStopConfirmMode(() => modes.push(getStopConfirmMode()));
  t.after(() => { unsubscribe(); setStopConfirmMode("double"); });
  setStopConfirmMode("single");
  setStopConfirmMode("double");
  assert.deepEqual(modes, ["single", "double"]);
});
