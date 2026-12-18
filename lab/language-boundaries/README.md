# Language-boundary lab (raze-lab-20261219, track 3)

One engineering workload, three TS/C# splits, measured on Linux. Not product code.

- Workload: Chadds FC-4 (`6034271`, port 1) re-evaluated at a 3 in and 4 in auto-join gap (the 3.954 in FR-1 gap),
  walked, priced with honest bounds, diffed; plus the Chadds SA 7 plenum clearance search on the real `Pe.Space` Bvh.
- B1 `ts/boundaries.ts` `runB1`: TS domain over C#'s raw capture. B2 `runB2`: C# domain core (`dotnet/Lab.Engine`) behind a
  PESR child. B3 `runB3`: C# measures and queries space, TS owns the rules, C# guards the apply with the TS rule.
- `./run-all.sh` reproduces everything (setup, crosscheck against the real `buildCalc`, runtime, browser/HMR, edit cycle,
  AOT/R2R/WASM). Results and the report land in `paths.ts` `OUT`.
