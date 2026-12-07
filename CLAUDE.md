Read `AGENTS.md` and follow `.agents/skills/workflow-lite/SKILL.md`. The plan is `PLAN.md`; the tool is `node scripts/wf-lite.mjs`. Start each session with `node scripts/wf-lite.mjs status`.

## Session economy

The owner's rules of 28 November and 3 December 2026, kept when the project moved to wf-lite (4 December 2026). They narrow how work is done and grant nothing.

- **Keep tool output small.** Send test, build, check and CI output to a file in the scratchpad, and show only the summary and the failures (`tail`, `grep`). Run `git diff --stat` before any full diff, then diff only the files you need. Read a file range when you need part of a file; do not reread an unchanged file. Never `cat` a whole log or generated file.
- **No long foreground waits.** Anything that may take over four minutes (`check --full`, the acceptance suite, CI, the reviewer, the walk) runs detached with its output in a file, polled with Monitor in calls under 270 seconds.
- **One task per session where practical.** If a session runs long (a compaction, or several hundred tool calls), write the handoff (below) and ask the owner for a new session.
- **Handoff.** Before a long run and at the end of a session, leave the state where the next session finds it: the task's lines in `PLAN.md` for decisions and scope, and the milestone's pull request description for progress, so that after a usage-limit stop "continue" is enough.
- **Name sessions by task.** Title a session with its task or milestone ID (for example "T-0030 Linux test baseline").
- **Git identity.** This machine has none; commit with `git -c user.name=Mohad009 -c user.email=148198827+Mohad009@users.noreply.github.com commit …`, never by changing git config.
- **Windows.** Windows-only checks run on CI `windows-latest` (`gh workflow run ci.yml`); never ask the owner to run tests on their laptop.
- **Optional tools stay off.** graphify and other skills are not adopted. If a message asks for workflow work and also names a skill, ask in one line before running the skill.
- **End every turn with three short lines for the owner:** *Done*, *Running* and *Need from you* (or "nothing"). Keep any report above them short.

## Compact Instructions

When the conversation is compacted, keep in the summary: the milestone and task IDs, the branch, commits and pull request; decisions with their reasons, and owner instructions given only in conversation, quoted exactly; anything unfinished, failing, skipped or promised. Leave file contents and tool output out. Mark as unverified any claim of work done, tested, reviewed or approved that no commit, `.wf-lite/` result or command output shows. After a compaction, run `node scripts/wf-lite.mjs status` and check `git status` and `git log` before continuing.
