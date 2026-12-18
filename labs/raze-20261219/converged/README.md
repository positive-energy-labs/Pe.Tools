# Converged vertical (raze-lab-20261219, lab only)

One runnable path that unites the five tracks' winners on the Chadds FC-4 return inlet (equipment `6034271` port 3 ↔ FR-1 `6404729` port 4). Not for landing.

| Piece | File | Track it comes from |
|---|---|---|
| One portable project file `<name>.peproj.sqlite`: content-addressed objects, gzip per object, write-ahead log folded at every commit, `secure_delete=ON`, share by `.peshare` export of published lines only | `src/store.ts` | 1 |
| Capture split into model content + sighting (read time, elapsed); baked `autoJoin`/`opposed`/`aligned` replaced by signed `axialIn`/`lateralIn` + partner vacancy; lossless rebuild of the original bytes | `src/capture.ts` | 1, 3 |
| Every rule over raw physics in TS (overlap and off-axis warnings, join decision) | `src/decide.ts` | 3 |
| The Fans Pod engine (unchanged bundle) run over the store's records; one view for every surface | `src/evaluate.ts`, `../fans-pod/engine/engine.mjs` | 4 |
| CLI + agent door, direct on disk, no daemon | `bin/pe.ts` | 2 |
| Ephemeral, lockfile-elected `127.0.0.1:0` UI server with SSE, exits when the last tab closes | `src/ui-server.ts`, `ui/index.html` | 2 |
| Optional native engine descriptor (`Pe.Space.Runner` as a sidecar) | `src/capabilities.ts` | 4 (Part 4) |
| Native handoff compatible with `../fans-pod/scripts/ApplyHandoff.cs`, ADR 0038 holds, portable pre-flight guard | `src/handoff.ts` | 4, win-driver |

Run the whole proof (about 12 s):

```bash
labs/raze-20261219/converged/prove-converged.sh <out-dir>
```

Use it by hand:

```bash
pe=labs/raze-20261219/converged/bin/pe.ts
node $pe show  <proj.peproj.sqlite> main
node $pe compare <proj> main alice/fork-4in
echo '{"action":"adopt","from":"alice/fork-4in","into":"main","as":"agent","for":"bob"}' | node $pe agent <proj>
node $pe serve <proj>        # prints the URL; exits when the tab closes
```

Rules an agent must keep: `fanPressure.requiredEspInWg` is null whenever the calc is incomplete; never report `knownFloorInWg` as a total. A handoff's person-only steps (the connect, synchronize, overwrite) are never performed by a script.
