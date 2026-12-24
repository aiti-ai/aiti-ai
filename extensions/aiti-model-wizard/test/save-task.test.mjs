// Save task registry / SSE replay / CAS helpers for the fast-save background phase.
import { createRequire } from "module";
import { Tester } from "../../../pi-plugins/pi-models-combo/test/util.mjs";

const require = createRequire(import.meta.url);
const wz = require("../core.cjs");
const { ok, finish } = Tester();

// Isolate this run from leftovers in the process-wide (globalThis) registry.
const provider = "save-task-test-" + process.pid + "-" + Date.now();

// ① epoch + task lifecycle
const e0 = wz.saveTaskEpoch(provider);
const e1 = wz.bumpSaveTaskEpoch(provider);
ok("① bump epoch", e1 === e0 + 1, e0 + "→" + e1);
const task = wz.createSaveTask({ provider, models: ["m1", "m2", "m1"], epoch: e1 });
ok("① models deduped", task.models.length === 2, JSON.stringify(task.models));
ok("① alive", wz.isSaveTaskAlive(task) === true);
const ev = wz.appendSaveTaskEvent(task, { stage: "probe-start", model: "m1", maxTokens: 32000 });
ok("① event seq starts at 1", ev.seq === 1 && ev.taskId === task.id);
ok("① latest by provider", wz.latestSaveTask(provider) === task);
ok("① summary shape", wz.saveTaskSummary(task).status === "running" && wz.saveTaskSummary(task).provider === provider);

// ② a second task for the same provider supersedes the first
const task2 = wz.createSaveTask({ provider, models: ["m1"], epoch: wz.bumpSaveTaskEpoch(provider) });
ok("② first superseded", task.status === "superseded" && !wz.isSaveTaskAlive(task));
ok("② first got a done event", task.events.some((x) => x.stage === "done" && x.status === "superseded"));
ok("② second alive", wz.isSaveTaskAlive(task2));

// ③ cancel keeps the saved config and stops the runner at its next checkpoint
ok("③ cancel", wz.cancelSaveTask(task2) === true);
ok("③ not alive after cancel", !wz.isSaveTaskAlive(task2));
ok("③ skip event", task2.events.some((x) => x.stage === "skip-requested"));
wz.finishSaveTask(task2, "skipped", { elapsedMs: 12 });
ok("③ done event", task2.events.at(-1).stage === "done" && task2.status === "skipped");
ok("③ finish twice is a no-op", wz.finishSaveTask(task2, "done", {}) === false);

// ④ SSE replay: buffered events above lastSeq are replayed, then the stream closes for a finished task
const res = wz.saveTaskSseResponse(task2, { lastSeq: 0 });
ok("④ sse content type", res.headers.get("content-type") === "text/event-stream");
ok("④ sse no-buffering header", res.headers.get("x-accel-buffering") === "no");
const text = await new Response(res.body).text();
ok("④ replays buffered events", text.includes("event: progress") && text.includes("skip-requested") && text.includes('"stage":"done"'));
const text2 = await new Response(wz.saveTaskSseResponse(task2, { lastSeq: task2.seq }).body).text();
ok("④ nothing left after lastSeq", !text2.includes("event: progress"), JSON.stringify(text2));

// ⑤ CAS helpers: a concurrent user edit always wins
const entry = { id: "m1", contextWindow: 128000 };
const changed = wz.applyEmptyFieldPatch(entry, { id: "m1", contextWindow: 999, maxTokens: 8192, name: "M1", enabled: false });
ok("⑤ only empty fields filled", changed.join(",") === "maxTokens,name" && entry.contextWindow === 128000 && entry.maxTokens === 8192 && entry.enabled === undefined, JSON.stringify(entry));
ok("⑤ cap correction only from the verified value", wz.applyCapCorrection(entry, 8192, 4096) === true && entry.maxTokens === 4096);
ok("⑤ cap correction refuses a moved value", wz.applyCapCorrection(entry, 8192, 2048) === false && entry.maxTokens === 4096);
ok("⑤ cap correction never raises", wz.applyCapCorrection(entry, 4096, 8192) === false);

// ⑥ probe order: ids with an unverified output cap go first (in task order), the rest keep the save payload
// order, and the limit never cuts an unverified cap in favour of an authoritative one
const t6 = wz.createSaveTask({ provider, models: ["glm-4.7", "glm-5.3", "glm-5.4"], epoch: wz.bumpSaveTaskEpoch(provider), verifyCaps: ["glm-5.4", "glm-5.4"] });
ok("⑥ verifyCaps stored + deduped", JSON.stringify(t6.verifyCaps) === JSON.stringify(["glm-5.4"]), JSON.stringify(t6.verifyCaps));
ok("⑥ unverified cap first within the limit", JSON.stringify(wz.saveTaskProbeOrder(t6, 2)) === JSON.stringify(["glm-5.4", "glm-4.7"]), JSON.stringify(wz.saveTaskProbeOrder(t6, 2)));
ok("⑥ limit keeps payload order for the rest", JSON.stringify(wz.saveTaskProbeOrder(t6, 3)) === JSON.stringify(["glm-5.4", "glm-4.7", "glm-5.3"]), JSON.stringify(wz.saveTaskProbeOrder(t6, 3)));
ok("⑥ ids outside the task are ignored", JSON.stringify(wz.saveTaskProbeOrder({ models: ["x"], verifyCaps: ["nope"] }, 6)) === JSON.stringify(["x"]));
ok("⑥ no verifyCaps → payload order unchanged", JSON.stringify(wz.saveTaskProbeOrder({ models: ["b", "a"] }, 6)) === JSON.stringify(["b", "a"]));

finish();
