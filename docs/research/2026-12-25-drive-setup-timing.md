# Queued Revit Drive Timing — Before Snapshot (2026-12-25)

Baseline measured 2026-12-25 at commit `75ef7fd9` with `Pe.Revit.Sdk` `0.1.0-beta.260`: one acceptance drive alone on the cloud desktop (16 CPU, 96 GB RAM, antivirus on), sample model `snowdon-26`, checkout already built. Warm total is 134.6 s, of which the check itself is 1.7 s.

## Before (2026-12-25, `75ef7fd9`)

| Step | Cold s | Warm s |
|---|---:|---:|
| Drive start to set-up start (python, re-exec with the SDK feed) | 1.6 | 1.5 |
| Set-up before `session start`: make the run home, copy the model | 9 | 9 |
| Start the Host (node) | 20 | 15 |
| `session start --plan` | 2.9 | 3.1 |
| `session start` | 68.9 | 47.0 |
| ... read the project (`dotnet msbuild -getProperty`, twice) | 3.7 | 4.2 |
| ... `dotnet build` (warm: nothing compiles, output is still rewritten) | ~24 | ~9 |
| ... copy output, stage start files, launch Revit | 1-2 | 1 |
| ... Revit process start to bridge up | 22.3 | 12.1 |
| ... hot-reload emitter, bridge up to `ready` | 17.2 | 20.3 |
| `doc open` | 7.2 | 6.6 |
| Set-up checks after the open (session list, doc list, dialogs) | 4.4 | 4.8 |
| **Set-up step** | **112.7** | **85.3** |
| `document()` + script + check | 1.7 | 1.7 |
| Teardown (`session stop` is 6 s; the last ~35 s have no SDK call, never explained) | 45.7 | 46.1 |
| **Drive total** | **161.7** | **134.6** |

## Observed mechanics

- The SDK (`Pe.Revit.Cli/SessionDev.cs`, `MaterializeDev`) always runs `dotnet build` on `session start --project`, with no up-to-date check and no flag to skip it; `dotnet build` starts one MSBuild node per CPU.
- `session start --snapshot` still builds, but drops the hot-reload emitter. `tools/acceptance.py setup` has no switch that passes `--snapshot`.
- Over one warm drive, CPU-seconds by process were: `dotnet` 123, antivirus 101, Revit 29, `node` 23.
- Three drives started together took 245 s each; started 90 s apart, 140 s each.

## Owed

- **Skip the no-op build in `Pe.Revit.Sdk` (~9 s warm, ~24 s cold, plus MSBuild/antivirus CPU spikes):** `MaterializeDev` in `Pe.Revit.Cli/SessionDev.cs` runs `dotnet build` unconditionally with no up-to-date check or `--no-build` flag. Needs an SDK change (either a `--no-build` flag on `session start` or an input-hash up-to-date check, plus capping `-m` or avoiding output rewrites that trigger antivirus scans).
- **Drop the hot-reload emitter (`--snapshot`) for drives that never reload (~20 s):** pending measurement and implementation in `tools/acceptance.py`.
- **Explain and cut the ~35 dead seconds in teardown:** pending investigation and measurement in `tools/acceptance.py`.
- **Start the Host and Revit side by side (~15 s):** pending safety check and measurement in `tools/acceptance.py`.
