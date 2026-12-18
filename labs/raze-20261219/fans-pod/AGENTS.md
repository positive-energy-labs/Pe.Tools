# Fans Pod (Chadds FC-4, forked auto-join gap)

For an agent working in this folder. Everything runs with plain Node 22+; nothing here needs Revit, the repo or a network.

## The one door

`node cli.mjs tool` reads ONE JSON request on stdin and writes ONE JSON reply on stdout.

| action | does | extra fields |
|---|---|---|
| `summary` (default) | runs the engine, returns a one-screen summary | `select`, `gap` |
| `run` | the full result artifact (`schema pe.fans-pod.result/1`) | `select`, `gap` |
| `handoff` | only the native handoff (`schema pe.fans-pod.native-handoff/1`) | `select`, `gap` |
| `edit-proposal` | patches an alternative, re-runs, returns the summary; `"save": true` writes `proposals/fc4-return.json` | `set: { "<altId>": { "deltaFt": [x, y, z] } }` |

`select` picks an alternative id from `proposals/fc4-return.json`; `gap` overrides the forked `autoJoinGapIn` (inches) for this call only.

Example: `echo '{"action":"edit-proposal","set":{"move-return-run":{"deltaFt":[-0.1518,-0.1517,-0.24]}}}' | node cli.mjs tool`

## Rules

- The reply's `resultHash` identifies the result. The browser Page (`pages/fans/index.html`) computes the same hash from the same inputs; quote it when you report a number.
- `pressure.totalStaticInWg` is null whenever the calc is incomplete. Never report `knownInWg` as a total: it is a floor over what was walked.
- `question1_measured.fidelity.captureCanAnswerFork` false means the saved capture cannot answer that gap. Say so; do not guess.
- The handoff's `personOnly` steps are a person's. `scripts/ApplyHandoff.cs` performs only `executable` steps, on a disposable copy of the model, and refuses if any target was hand-edited since the capture.
- To change the engine, edit `engine/src/` and rebuild with `node tools/build.mjs` (needs a Pe.Tools checkout); `provenance.json` then records the new bundle hash and every upstream source it closes over.
