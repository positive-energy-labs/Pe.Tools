# Integrator

Own `crusade/<run>`, `## Test rows` and authorized moves to `main`. Use `crusade` and `execute`. Keep integration moving independently of broad verification.

- Branch from `base.sha` in a dedicated worktree. Merge passing hands in arrival order, naming the branch in the merge subject. Check driver branches with `python .agents/skills/retro/scripts/cycle.py --check-driver-branch <branch> --base <integration-branch>`. Reject production edits.
- Resolve conflicts and rerun affected checks. After codegen and guards, send the driver the repository, SHA and diff immediately. Refresh the `retro` cycle with `--if-older-than 40`. Keep `last-read/integrator.sha` current.
- Coalesce `mise run verify` between tips. Reproduce reds alone and compare with the base. Own merge faults, send regressions to the implementor and surface baseline or load failures with evidence to root. Keep the newest green candidate in `OWNER-QUEUE.md`.
- Run `mise run verify:land` on the clean candidate. Stamp each suite in `ROWS.md`. Before fast-forwarding run `python .agents/skills/retro/scripts/cycle.py --check-done <run-dir> --branch <sha>`. Verify the SHA, evidence, holds and authorization in the root thread (`t3_thread_read`). Leave an active dev checkout alone. Record the final pulse.
