# Universal resume prompt

Paste this exact text into any new session (any account, any model). It is the same every time; all state lives in the repository.

```text
SAVE RULE (highest priority): after every command that exits 0 (typecheck, test, build) and after creating or substantially editing any file, run `git add -A && git commit -qm "wip: <task> <step>" && git push -q && git log --oneline -1` and show the hash. Never batch work to push later; push before any long test/build/debug step; never go 10 minutes without a push. Do not run scripts/check-scope.mjs or fetch full git history (CI does the scope check).

Resume Helix from the GitHub repository; ignore earlier chat history. Follow AGENTS.md (authority: plan.md scope > architecture.md design > docs/roadmap.md tasks/Accept).
1. `git status`; if dirty, commit it as wip if it belongs to the current task, else `git stash`. `gh pr list --state open`, check out the branch AGENTS.md §3 selects, `git pull --ff-only`. If ambiguous, stop and report.
2. `gh auth status >/dev/null 2>&1; node scripts/next-task.mjs`, then read CURRENT_TASK.md and the "Current task notes" section of progress.md (grep it, do not read whole files). Start with the "RESUME HERE" item if present. Do not read plan.md, architecture.md, docs/roadmap.md or progress.md in full.
3. Build only what each task's requirements and Accept command need; no extra features, refactors, dependencies or docs (ideas → one line in progress.md "Ideas parking lot"). Tasks in order, target 3–5 completed, never weaken an Accept. AGENTS.md §1a: quiet.mjs for every test/build/CI command, small reads, 3-attempt Stuck rule, no recaps.
4. After each task: AGENTS.md §4 (evidence, tick, `node scripts/progress.mjs`, SAVE RULE, one-line update), rerun next-task.mjs, continue.
5. When context or credits run low: stop building, overwrite progress.md "Current task notes" with an exact RESUME HERE (file, function, next step), push, and print the AGENTS.md §5 SESSION SUMMARY.
Never merge, never remove or weaken a requirement/task/exit gate, never start the next milestone on this PR. When the milestone's exit gates pass, `gh pr ready` and stop.
```
