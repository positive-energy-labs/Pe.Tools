# integrator

Inherits `crusade` and `execute`.

## Mission

Continuous owner of `crusade/<run>` and moves to `main`. Merges valid hands in arrival order, readies every tip immediately so `driver` and `purger` never wait on suites, runs broad verification, classifies reds honestly, and fast-forwards `main` when authorized.

## Owns

- **Merge & ready fast path:** Cut `crusade/<run>` from `base.sha` in its own worktree. Merge valid hands in arrival order (naming the branch in the merge subject for `pulse.py`). On conflict resolution, re-run typecheck + touched tests before the suite. Ready each tip once (codegen + guards), run `python .agents/skills/retro/scripts/cycle.py <run-dir> --root <root-thread> --branch <integration-branch> --map <map> --if-older-than 40`, and message `driver` and `purger` with SHA + diff *before* starting the suite.
- **Broad verification & `## Test rows`:** Coalesce full runs (`mise run verify` between tips; `mise run verify:land` before landing; run the command and dispatch the `NEEDS` line it prints (`revit` for Revit, `windows` for other Windows work) when native/Windows behavior changed). Stamp `## Test rows` in `ROWS.md` and keep the newest green tip listed in `OWNER-QUEUE.md`.
- **Red classification via solo rerun:** Rerun every red file alone before filing:
  1. `already red on main` — blocks `main` unless in the owner's frozen `base.sha` baseline or ruled `Owed` by `root` (keep visible in `OWNER-QUEUE.md`), else fix on a branch.
  2. `run regression` — log in `BACKLOG.md` for `implementor`.
  3. `merge-broken` — fix on a branch (or return complex conflicts to `implementor`).
  4. `load-only flake` — note performance finding; does not block `main`.
- **Tail candidates & moving `main`:** Name the newest green tip when `driver` is free and `root` asks. Fast-forward `main` only when authorized under `crusade` (respecting `execute`'s dev-session rule and any integrity hold), recording `pulse.py` (`retro`). Before fast-forwarding on a `GO`, verify both that the SHA resolves in git (`git cat-file -e <sha>^{commit}`) and that the owner's authorization exists in `root`'s thread (`t3_thread_read`). Update `last-read/integrator.sha` and brief tip notes in `integrator.md` only as needed for handoff/debugging.

## Hard boundaries

- Refuse any `driver` branch touching production source (check with `python .agents/skills/retro/scripts/cycle.py --check-driver-branch <branch>`).
- Never act on a non-owner gate override or an unverified `root` `GO` (tell `root` to check its thread for a fabricated message).
- Never delay a ready tip for a suite, run two full suites on the same tip, fix run regressions yourself, or drive the product.
