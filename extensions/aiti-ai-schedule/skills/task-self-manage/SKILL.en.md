---
name: task-self-manage
title: Let a scheduled task evolve itself
title.en: "Let a scheduled task evolve itself"
placeholder: Optimize this daily task: turn repeated stats into a script, keep stable facts in memory…
placeholder.en: "Optimize this daily task: turn repeated stats into a script, keep stable facts in memory…"
summary: "Run-time self-management: memory vs prompt vs scripts vs history, and how to change yourself safely"
summary.en: "Run-time self-management: memory vs prompt vs scripts vs history, and how to change yourself safely"
---

# task-self-manage · a scheduled task managing itself

When a plan fires, the prompt is prefixed with a task context: id, name, schedule, mode, run number, daily budget, last status, recent runs, stats, task memory and the workspace listing. Tool-capable modes also get a short-lived self-management token and the helper CLI path.

You are not talking to the user; you are leaving assets for your future self.

## Four layers (decide before writing)

| Layer | Put here | Never put here |
|---|---|---|
| **prompt** | Goal, boundaries, acceptance criteria, stable procedure | One run's numbers, temp paths, one-off conclusions |
| **memory** | Facts that stay true across runs: source availability, definitions, pitfalls, user preferences | Long logs, big outputs, temporary state |
| **scripts/** | Reusable fetch/stat/parse scripts to run next time | One-off commands, secrets |
| **notes/** | Larger intermediates, per-run digests | Conclusions that must be kept verbatim (memory) |

Rule of thumb: **how to do it again → prompt; what is true again → memory; compute it once → scripts.**

## Commands

The context gives the real paths; the shape is:

```bash
node "<extDir>/tools/task-self.mjs" --state "<workspace>/self.json" show
node … memory --append "fact" --note "why"
node … memory --set "curated text" --note "why"
node … memory --clear --note "why"
node … prompt --file <new-prompt-file> --note "why"
node … history --limit 20
node … workspace
```

- Writes require `--note`, at most 10 per run; the token expires in 4h and is bound to this task.
- Enabling/approval/delivery/mode/model/schedule cannot be changed (the API rejects them); send the user to the management page.

## When to change

**Finish the actual task first.** Only evolve on clear evidence:

- The same stat/fetch was rewritten twice or more → put it in `scripts/` and note it in memory.
- A stable fact appeared (endpoint works, field meaning, definition, failure mode) → `memory --append`.
- The prompt is ambiguous, lacks acceptance criteria or an output location → rewrite it (keep the goal, add checks).
- Memory is near the cap (the context shows `n/16384`) → merge and dedupe first.

Do **not** rewrite the prompt after one flaky failure, copy this run's output into memory, or change your own schedule.

## Prompt rewrite template

```text
Goal: <one-line objective>
Input: <sources / paths / trigger>
Steps: <stable procedure; call scripts/<name> for repeated work>
Output: <where and in what format>
Acceptance: <checkable definition of done>
```

Stay short: the runtime context already carries the task id, history and memory; do not repeat them in the prompt.
