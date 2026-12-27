# .private

Machine-local data that must never be committed, bundled, or served from a release build. Everything here except this file is gitignored. Delete this folder and every test that reads it skips; nothing fails.

Tests and scripts resolve the root from `PE_PRIVATE_FIXTURES`, defaulting to `<repo>/.private/fixtures`. C# tests call `PrivateFixtures.Dir("<relative>")` (`eng/PrivateFixtures.cs`); TypeScript tests `skipIf` on `existsSync`; python and PowerShell scripts take a `--project` or `-SourceR10` default under the same root.

## Layout

| Path | What | Canonical copy |
|---|---|---|
| `fixtures/project-a/rhvac/` | RHVAC takeoff eval set: `oracle.extract.json`, `takeoff/rooms_*.tsv`, `bluebeam/*.markups.json`, `room-map.json`, `tolerances.json`, `conventions.json`, `local.r10` | kaitpw, firm G: drive |
| `fixtures/project-a/partition/live`, `main-09` | Partition solver captures: input, probes, answer | recaptured by `eval/rhvac/partition-run.py` |
| `fixtures/project-a/web/` | Browser takeoff demo: `manifest.json`, extract, room map, TSVs, `zones.json` (45 declared zones) | derived from `rhvac/` |
| `fixtures/project-b/rhvac/` | second RHVAC eval set, two levels | kaitpw |
| `fixtures/project-c/partition/live`, `level2` | Partition captures | recaptured |
| `fixtures/project-d/partition`, `truth` | Partition solver captures: whole-level doors input, locked zones, probes; hand-drawn and takeoff truth | recaptured; truth from kaitpw and the takeoff PDFs |
| `fixtures/families/hcb/HCB.rfa` | Mechanical-equipment family: three extrusions on unnamed planes, two face-centred duct connectors, one electrical; read by `FamilyModelCaptureTests` | kaitpw, 2026-10-06 field capture |
| `fixtures/project-d/partition/room-boundary.json`, `fixtures/project-e/partition/room-boundary.json` | Live Room boundary dumps: a closed loop with a sub-tolerance joint gap, and an open-plan open loop (`BoundaryRingTests`) | mileage run 2026-09-26 |
| `fixtures/ashrae/fitting-tables.json` | ASHRAE duct-fitting coefficients, third-party values kept out of the public repo; the fan replays and two hand-computed totals read it through `private-tables.fixture.ts` and skip without it. Every other duct test uses made-up tables | Revit's installed ASHRAE tables |
| `fixtures/loads/` | ACCA Manual J tables (`tables.json`) and printed example houses (`printed/`); `printed-houses.test.ts` skips without them | `tables.json` from `tools/loads/manual_j_tables.py engine`; the houses from the book in `loads/manual-j/`. On kaitpw's machine this folder, `loads/manual-j`, `loads/lab` and `loads/exam` are links into the private load repository, which holds the only copy |
| `rewrite/` | inputs for the 2026-09 history rewrite | disposable after the rewrite |
| `banned-names.txt` | the client and person names the example-Pod hygiene tests refuse, one per line; the names are the secret, so the list never ships | kaitpw; `ts/apps/host/tests/banned-names.ts` reads it and skips when absent |
| `sdk-feed/` | optional home for the local NuGet feed if it leaves `eng/sdk-feed` | NuGet |

Project tokens are deliberate. Never put a client name in a path or a file under `dotnet/`, `ts/`, `eval/`, or `docs/`.

The working tree has carried no client name since 2026-10-21 (aliases project-a to project-d). Git history before that still does, in about 2,450 commits' diffs and 38 commit messages; kaitpw deferred that rewrite on 2026-10-21 as too large for now. When it runs, `banned-names.txt` is the term list and `rewrite/` the home for its inputs.
