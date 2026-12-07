# Agent instructions (wf-lite)

This project uses **wf-lite**: one plan file, fast checks per task, small task reviews, one gate per milestone.

- Plan: `PLAN.md` — the active milestone, its acceptance criteria and `- [ ]` tasks, upcoming and completed milestones, decisions.
- Settings: `wf-lite.json` — `checks.fast`, `checks.full`, `run`, `walk`, `trusted_branch`, `task_review`, `trivial`, `history_dir`, `milestone_size`.
- Procedure: `.agents/skills/workflow-lite/SKILL.md`.
- Tool: `node scripts/wf-lite.mjs status` names the next action. Start every session with it.
- Reviewers: `.claude/agents/task-reviewer.md`, `.claude/agents/milestone-reviewer.md` and `.claude/agents/trial-walker.md`, always launched in a fresh context with only the packet or brief.
- History: `docs/history/` (or `history_dir`) — one committed file per completed milestone with its gate record; read it for past milestones, do not edit it.

Rules:
- Only the owner accepts a milestone, explicitly, in their own words.
- Do not weaken checks, skip tests or edit verdict files by hand.
- `.wf-lite/` holds local evidence and is not committed; `done` writes the lasting gate record to `history_dir`.
- `done --force` needs `--reason`, and only on the owner's explicit override.
- If `docs/workflow/` exists, it is the archive of the previous workflow: read it for history, do not edit it.

## Rolling back to agent-workflow

wf-lite replaced agent-workflow v2.19.11 on 4 December 2026. The tag `pre-wf-lite` (commit `9fba8bf`) is the last commit on the old workflow, and the old setup is left in place (`docs/workflow/`, `scripts/wf`, `.cache/agent-workflow/`, `.github/workflows/*.yml.disabled`, `.claude/agents/independent-reviewer.md`). To go back, on a new branch from `main`:

1. `git checkout pre-wf-lite -- AGENTS.md CLAUDE.md .claude/agents/trial-walker.md .github/workflows/wf-ci.yml .github/workflows/wf-status.yml`
2. `git rm -r --cached .github/workflows/wf-ci.yml.disabled .github/workflows/wf-status.yml.disabled` and delete them; optionally remove `PLAN.md`, `wf-lite.json`, `scripts/wf-lite.mjs`, `.agents/skills/workflow-lite/` and `.claude/agents/milestone-reviewer.md`.
3. Bring any work done under wf-lite into `docs/workflow/` records (task status, evidence on a pull request), then run `scripts/wf next`.

(`node scripts/wf-lite.mjs restore --project .` does steps 1–2 for the entry points and wf-ci.yml, but only on the checkout where adopt ran, because its backup is in the gitignored `.wf-lite/`.)
