---
name: workflow-lite
description: Deliver the active milestone in PLAN.md with a fast task loop, small fresh-context task reviews, and one milestone gate (full checks, fresh-context review, headless walkthrough, owner acceptance).
---
`PLAN.md` is the plan; `wf-lite.json` holds the check commands, review triggers and walk settings; `node scripts/wf-lite.mjs status` names the single next action. Run it at the start of every session and whenever unsure.

## Task loop (repeat per task, on any branch, no per-task PR)
1. **Implement** the first `- [ ]` task of the active milestone. Stay inside its scope; note new work as a new `- [ ]` line instead of doing it.
2. **Check**: `node scripts/wf-lite.mjs check` (fast checks). Fix until it passes.
3. **Commit** with the task id in the message.
4. **Update PLAN.md**: tick the task `- [x]` (in the same commit or the next one). Record any decision under `## Decisions`.
5. **Task review, when `status` says it is due** (after `task_review.every_tasks` tasks, `max_lines` changed lines, or a change under `risk_paths`): `node scripts/wf-lite.mjs task-review` writes `.wf-lite/task-review-packet.md`. Launch the `task-reviewer` agent in a fresh context with only that path. Record its last line with `task-review --record pass` or `--record changes-required`. On changes required, add one `- [ ]` task per finding **directly after the last ticked task**, commit, fix them, and review again when `status` says so.

## Milestone gate (once all tasks are `[x]`, tree clean)
1. `node scripts/wf-lite.mjs check --full` — must pass at HEAD.
2. `node scripts/wf-lite.mjs review` writes `.wf-lite/review-packet.md`. Launch the `milestone-reviewer` agent in a fresh context with only that path. Record its last line:
   `node scripts/wf-lite.mjs review --record pass` or `--record changes-required`.
   Changes required: add one `- [ ]` task per finding, go back to the task loop.
3. If `walk.enabled`: `node scripts/wf-lite.mjs walk` writes `.wf-lite/walk-brief.md`. Launch the `trial-walker` agent (headless, background) with only that path. Record `walk --record pass|fail`; on fail, add tasks and loop.
4. **Owner acceptance**: give the owner the milestone outcome, acceptance criteria, review and walk summaries, and how to try it. Wait for an explicit yes in their own words. A verdict file, a passing check or silence is never acceptance.
5. `node scripts/wf-lite.mjs done --note "<what the owner said, and any trial they ran>"` archives the milestone: it writes the gate record and the completed plan to `history_dir` (default `docs/history/`), leaves a stub in `PLAN.md`, and promotes the next milestone. Commit `PLAN.md`, `wf-lite.json` and the history file together; merge or open one PR per milestone as the owner prefers.

## Rules
- Never record a review or walk verdict you did not receive from the fresh-context agent.
- A commit after a verdict makes it stale, unless it changes only `trivial` files (by default Markdown at the root and under `docs/`, and version-only bumps of `package.json` / lockfiles): re-run the gate steps that `status` names.
- `done --force` needs `--reason`, normally the owner's own words; it is for the owner's explicit override, never a shortcut. The reason and what was missing go into the committed gate record.
- Never weaken `checks` in `wf-lite.json` to get a pass; changing them, the review triggers or the `trivial` list needs the owner.
- When `status` warns that the milestone is large, tell the owner and offer to move the remaining tasks to a new milestone.
- Keep working evidence (packets, briefs, screenshots) in `.wf-lite/` — it is gitignored. Commit only what `done` writes to `history_dir`.
- `docs/workflow/`, if present, is a read-only archive of the previous workflow; `history_dir` holds wf-lite's own read-only history.
- Stop and ask the owner when a task is ambiguous, a decision under `### Open` blocks it, or scope would grow.
