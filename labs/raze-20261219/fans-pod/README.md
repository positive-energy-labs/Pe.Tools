# Fans Pod: Chadds FC-4, forked auto-join gap (raze lab prototype)

A first-party calculation (the `/fans` route's fan static-pressure walk) repackaged as a forkable Pod folder:

- `engine/engine.mjs` — the first-party `@pe/ducts-domain` calc, bundled with the Pod's re-measure and healer-gate predictor. One file, no dependencies; Node, Chromium and an agent shell run the same bytes.
- `criteria/firm.fork.json` — the firm criteria this Pod runs under, with each forked cell naming its upstream value (`autoJoinGapIn` 3 → 4 in).
- `captures/` — the saved `ducts.snapshot.walk` read (identical bytes to the repo fixture; `provenance.json` hashes both).
- `proposals/fc4-return.json` — the editable proposal and its alternatives.
- `pages/fans/index.html` — the browser Page.
- `cli.mjs` — the CLI and the agent door (`AGENTS.md`).
- `handoff/native-handoff.json` + `scripts/ApplyHandoff.cs` — the guarded native step for a disposable Chadds R25 copy.
- `provenance.json` — fork lineage: base commit, every first-party source file the bundle closes over (path + sha256), criteria and capture hashes.

Holds client model element ids, so it is NOT under `examples/pods` (those ship in every build; see the `pdrop` precedent in `docs/features/pods/LEDGER.md`).

Run: `node cli.mjs run --summary`. Rebuild: `node tools/build.mjs`. Chromium proof: `node tools/drive-chromium.mjs <out>`.
