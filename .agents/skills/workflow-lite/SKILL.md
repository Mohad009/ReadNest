---
name: workflow-lite
description: Deliver the active milestone in PLAN.md with a fast task loop and one milestone gate (full checks, fresh-context review, headless walkthrough, owner acceptance).
---
`PLAN.md` is the plan; `wf-lite.json` holds the check commands and walk settings; `node scripts/wf-lite.mjs status` names the single next action. Run it at the start of every session and whenever unsure.

## Task loop (repeat per task, on any branch, no per-task PR)
1. **Implement** the first `- [ ]` task of the active milestone. Stay inside its scope; note new work as a new `- [ ]` line instead of doing it.
2. **Check**: `node scripts/wf-lite.mjs check` (fast checks). Fix until it passes.
3. **Commit** with the task id in the message.
4. **Update PLAN.md**: tick the task `- [x]` (in the same commit or the next one). Record any decision under `## Decisions`.

## Milestone gate (once all tasks are `[x]`, tree clean)
1. `node scripts/wf-lite.mjs check --full` — must pass at HEAD.
2. `node scripts/wf-lite.mjs review` writes `.wf-lite/review-packet.md`. Launch the `milestone-reviewer` agent in a fresh context with only that path. Record its last line:
   `node scripts/wf-lite.mjs review --record pass` or `--record changes-required`.
   Changes required: add one `- [ ]` task per finding, go back to the task loop.
3. If `walk.enabled`: `node scripts/wf-lite.mjs walk` writes `.wf-lite/walk-brief.md`. Launch the `trial-walker` agent (headless, background) with only that path. Record `walk --record pass|fail`; on fail, add tasks and loop.
4. **Owner acceptance**: give the owner the milestone outcome, acceptance criteria, review and walk summaries, and how to try it. Wait for an explicit yes in their own words. A verdict file, a passing check or silence is never acceptance.
5. `node scripts/wf-lite.mjs done` archives the milestone and promotes the next one. Commit `PLAN.md` and `wf-lite.json`; merge or open one PR per milestone as the owner prefers.

## Rules
- Never record a review or walk verdict you did not receive from the fresh-context agent.
- Any commit after a verdict makes it stale: re-run the gate steps that `status` names.
- Never weaken `checks` in `wf-lite.json` to get a pass; changing them needs the owner.
- Keep evidence (packets, briefs, screenshots) in `.wf-lite/` — it is gitignored; do not commit it.
- `docs/workflow/`, if present, is a read-only archive of the previous workflow.
- Stop and ask the owner when a task is ambiguous, a decision under `### Open` blocks it, or scope would grow.
