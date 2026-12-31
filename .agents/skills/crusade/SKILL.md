---
name: crusade
description: Run an autonomous multi-role campaign or closed-loop wave run across many agents. Trigger on "crusade", "control", "campaign", "run the waves", "drive the agents", "overnight", "run this while I sleep", "set a loop on", or "goal loop". Use `delegate` for normal interactive delegation.
argument-hint: "Which map/plant, which standing roles or sensor, and what limits hold?"
scope: general
---
# Crusade

Start from the approved map’s `## Done when`. Carry its IDs through briefs and proofs. Submit independent work immediately. Integrate continuously. Report checks and proven outcomes separately.

## Who owns what

| Role | Scope |
|---|---|
| `root` | Direction, staffing, architectural judgment, scope, owner decisions and handoff |
| `implementor` | One wave of up to eight independent writers, their receipts and backlog triage. Skip for a small fix |
| `integrator` | Integration branch, arrival-order merges, test rows and authorized fast-forward |
| `driver` | User journeys on frozen commits, independent readback and proof tooling |

Use only the roles needed. Give every brief the absolute run directory. Keep decisions and evidence on disk. Messages wake partners on completion or blockage.

## Where to go wide

`root` commissions an independent read when the first working path exposes a consequential design choice. Trace real callers through failure and recovery while a redraw is cheap.

Give the last fresh reader the approved map and integrated candidate. **If we deleted the map today, what would the owner believe works that still doesn’t?** Ask for a demonstrated counterexample. No findings is a win.

Let architecture grow when a shared mechanism removes repeated work or unlocks the promised capability. Before substantial deletion, independently reconcile retained behavior and replacement coverage. Writers own removing superseded paths. Target remaining reviews by risk (`AGENTS.md`). Avoid routine sweeps and per-slice gates.

## How work converges

- Establish shared contracts on a common base (`delegate`). Give each writer a fresh worktree, starting SHA and production line budget up front. Hand passing local tests, commit and evidence to `integrator`. Name where deleted behavioral coverage moved.
- Merge valid branches in arrival order, never cherry-pick. Notify `driver` at each ready tip before broad verification. Coalesce suites. Pause only the affected work for data loss, wrong-target mutation or a broken contract. Escalate immediately to `root` and `integrator`.
- Record each repository and commit in `ROWS.md`. Test rows prove the exact candidate. Journey proofs carry while declared feature and proof inputs are unchanged. Keep raw evidence. A failed or deferred check cannot certify behavior.
- On a confirmed product failure, preserve state, file the reproduction in `BACKLOG.md` and stop that pass. One writer proves it red on the base, fixes it and drives it green. Carry that proof through integration when the relevant paths still match. The driver fixes harness faults separately.

## Protect the landing

**What promise of this cut becomes false if we defer this?** Ask as soon as a small fix becomes a design project. Count the proofs it would reopen. If the promise holds, `root` records the evidence, consequence and decision to revisit with the owner after landing in `OWNER-QUEUE.md` as `Owed`. Keep required proof and run-introduced regressions visible until resolved, the affected change withdrawn or the owner explicitly rules otherwise.

Track the same failure across branches and tips. Check the production delta early. Stop at 60 active minutes, twice the line budget or growth where shrinkage was promised. Checkpoint and reconsider scope before splitting or redrawing. Keep the owner's ceiling fixed.

If a review fix round fails, stop patching. If repairs contradict another case, pause dependent work and ask a fresh reader to explain both examples. Correct faulty evidence, redraw once or withdraw the change. Withdraw a regression still present after two fix waves. Keep the failed example. If commits advance for two cycles without more valid journey proofs, park, harvest proven work and restart the remainder with a fresh root.

## Authority and closure

- Confirm the plan, provider exceptions and landing authority up front. Wait only for irreversible risk or owner-only proof after that. Make reversible decisions and record them. Only the owner can change gates, ceilings, wakes or landing authority.
- Replace standing partners before context loss (300k tokens or 300 turns). Verify the replacement before handing off. Reroute around quotas within review policy.
- Group owner-machine work, give an expected finish and say when evidence is copied off and the machine can close. Measure speed with paired alternating runs on an idle machine.
- Before landing, require authorization, green test rows at the candidate, `cycle.py --check-done`, no regressions and backlog resolved or explicitly owed. Only the owner can accept specific gaps for a partial landing. Keep that map open. Serialize overlapping landings. Release resources and delete the wake on close or park.

For a fixed defect list without standing roles, see `sensor-loop.md`.

## This repo

Start on Linux. Seed `.artifacts/runs/<run>-<yyyymmdd>/` with `python .agents/skills/retro/scripts/cycle.py --init <run-dir> --map <approved-map>`. Use the generated formats and `.agents/roles/`. See `retro` for reports and `execute` for proof. Default root to Gemini Neon, or Claude Opus for heavy live Revit work. Check live availability before staffing.
