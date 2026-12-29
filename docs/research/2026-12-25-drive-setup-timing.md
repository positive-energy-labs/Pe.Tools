# Queued Revit Drive Timing — Before Snapshot (2026-12-25) & After (2026-12-26)

Baseline measured 2026-12-25 at commit `75ef7fd9` with `Pe.Revit.Sdk` `0.1.0-beta.260`: one acceptance drive alone on the cloud desktop (16 CPU, 96 GB RAM, antivirus on), sample model `snowdon-26`, checkout already built. Warm total was 134.6 s, of which the check itself (`document()` + script + check) was 1.7 s.

## Before baseline (2026-12-25, `75ef7fd9`)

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

### Observed mechanics (2026-12-25)

- The SDK (`Pe.Revit.Cli/SessionDev.cs`, `MaterializeDev`) always runs `dotnet build` on `session start --project`, with no up-to-date check and no flag to skip it; `dotnet build` starts one MSBuild node per CPU.
- `session start --snapshot` still builds, but drops the hot-reload emitter. `tools/acceptance.py setup` previously had no switch that passed `--snapshot`.
- Over one warm drive, CPU-seconds by process were: `dotnet` 123, antivirus 101, Revit 29, `node` 23.
- Three drives started together took 245 s each; started 90 s apart, 140 s each.

## What changed (2026-12-26)

1. **`--snapshot` default in `tools/acceptance.py setup` (opt-in `--hot-reload`):** Audited all drives in `tools/drives/` — none hot-reload C# mid-run (`hydronic.py` uses `session hr --restart`, `restart-keep-discard.py` uses Host `instances.restart`, and `pe-revit test --attach` runs against the loaded build on snapshot sessions). Dev sessions now pass `--snapshot` by default (`shape.reload == "none"`), dropping the ~15–20 s hot-reload emitter wait and cutting Revit private memory from ~546 MB to ~309 MB. Pass `--hot-reload` to keep the emitter. In `tools/drive.py`, reusing a snapshot session skips `session hr` when no loaded C# changed and goes straight to `session hr --restart` when it did.
2. **Fixed the ~31 s dead spin in teardown (`tools/acceptance.py`):** Teardown's post-stop wait loop (`30 s` bound) checked whether any live process's `CommandLine` contained the checkout path while excluding only `os.getpid()`. Every drive run through `drive.py` re-execs itself via `tools/workstation.py with-sdk-source -- ...`, whose process is our own grandparent and stays alive until `acceptance.py teardown` exits — so the wait loop spun for the full 30+ s on every drive and falsely logged `workstation.py` in `teardown.json["residue"]`. `processes()` now selects `ParentProcessId` and `checkout_residue()` excludes our own ancestor chain while continuing to wait on and report any leaked child/sibling processes.
3. **Overlapped Host startup with `session start` + `doc open` (`tools/acceptance.py`):** After `session start --plan` succeeds, setup spawns the Host process, records its launcher PID in `run.json`, runs `session start` and `doc open`, and adopts the already-booted Host right before `census(run, "setup")` (reloading `run.json` so `sessions` and `revitPids` are preserved, and adopting on failure so teardown still shuts the Host down cleanly). **Undone 2026-12-29:** a Revit that booted before the Host found none and its add-in started a second one, outside the run. The Host serves before `session start` again, which costs its ~15 s.
4. **Windows 8.3 temp-path fix in `service()` (`tools/acceptance.py`):** Compare against `CHECKOUT.resolve()` so Windows tests with 8.3 short temp paths match resolved `sourceRoot` paths.

## Before vs After on the cloud desktop (2026-12-26, same `snowdon-26` drive)

Same minimal drive (`setup --year 2026 --model snowdon-26=A.rvt`, `document()`, element-count `script`, `check`, automatic `teardown`) queued alone on the cloud desktop (`Revit before []`). Before at `c16ac8470`; after at `5fc3eb9fe` (cold C# build after switching branches, then warm checkout).

| Step | Before (`c16ac8470`, warm) | After (`5fc3eb9fe`, cold) | After (`5fc3eb9fe`, warm) |
|---|---:|---:|---:|
| Drive start to set-up start (python, re-exec with SDK feed) | 1.0 s | 0.9 s | 0.9 s |
| Set-up before Host / `session start --plan` (`build_host`, run home, copy model) | 14.4 s | 11.9 s | 11.7 s |
| Start the Host (node) | 15.5 s | 0.0 s (overlapped) | 0.0 s (overlapped) |
| `session start --plan` | 3.6 s | 3.1 s | 3.2 s |
| `session start` | 63.5 s | 44.6 s | 33.0 s |
| ... read project (`dotnet msbuild -getProperty`, twice) | 3.5 s | 3.7 s | 3.8 s |
| ... `dotnet build` + copy/stage + launch Revit | 23.4 s | 26.3 s | 13.4 s |
| ... Revit process start to bridge up / `ready` | 21.8 s | 14.4 s | 15.6 s |
| ... hot-reload emitter, bridge up to `ready` | 14.6 s | 0.0 s (`--snapshot`) | 0.0 s (`--snapshot`) |
| `doc open` | 6.5 s | 8.4 s | 8.0 s |
| Set-up checks after open (`session list`, `doc list`, `dialogs`, owner diff) | 3.7 s | 4.0 s | 3.8 s |
| **Set-up step** | **107.5 s** | **72.4 s** | **59.9 s** |
| `document()` + script + check | 1.7 s | 1.8 s | 1.7 s |
| Teardown (`session stop` 5.4–5.8 s; ancestor residue spin 32 s -> 0 s) | 44.6 s | 15.5 s | 17.5 s |
| `teardown.json` `residue` | `[4952]` (`workstation.py`) | `[]` | `[]` |
| **Drive total (steps / wall)** | **154 s / 156.2 s** | **90 s / 91.9 s** | **79 s / 81.2 s** |

## Three-at-once concurrency check (2026-12-26, `5fc3eb9fe`)

Three identical `snowdon-26` drives submitted simultaneously (`--no-wait`) at `02:30:18Z` through the job queue (90 s stagger across up to 3 Revit lanes):

| Run | Queue start (UTC) | Spacing | Verdict | Set-up s | Total s (steps / wall) | Notes |
|---|---|---:|---|---:|---:|---|
| 1 | `02:30:26.5` | — | PASS | 74.6 | 93 / 94.6 | Checkout 1 (rebuilt after branch switch) |
| 2 | `02:32:04.4` | +97.9 s | PASS | 80.3 | 98 / 99.8 | Pool checkout 2 (cold build) |
| 3 | `02:33:42.7` | +98.3 s | PASS | 58.9 | 77 / 79.1 | Checkout 1 (warm) |

All three passed with starts ~98 s apart and no interference.

## Owed

- **Skip the no-op build in `Pe.Revit.Sdk` (~9–13 s warm, ~24–26 s cold, plus MSBuild/antivirus CPU spikes):** `MaterializeDev` in `Pe.Revit.Cli/SessionDev.cs` runs `dotnet build` unconditionally on `session start --project` with no up-to-date check and no `--no-build` flag, starting one MSBuild node per CPU and rewriting output (which triggers antivirus scans). Needs an SDK change: add `--no-build` or an input-hash up-to-date skip on `session start`, and consider capping `-m` when several jobs share the cloud desktop.
- **Reuse Host build assets on clean checkouts (~5–8 s in pre-`session-start` setup):** `tools/acceptance.py setup` runs `pnpm install --frozen-lockfile --prefer-offline`, `ops-catalog-hash.ts`, `@pe/ui build`, and `stage-t3-runtime --cache` on every run unless `--reuse-build` is passed. Enabling the existing commit + asset fingerprint reuse receipt by default on clean checkouts would trim pre-`session-start` setup further.
- **Trim remaining teardown overhead (~4–6 s):**
  - `census(run, "teardown")` runs `session list --id`, `doc list --id`, and `session dialogs --id` against a session `launches_are_clear` already verified stopped (3 × `exit=3 session.no-match`, ~1.5–4.5 s).
  - `processes()` and `listeners()` spawn PowerShell (`Get-CimInstance Win32_Process` / `Get-NetTCPConnection`, ~1–1.5 s per call) in `stop_host`, `census`, the post-stop wait loop, and `teardown_receipt`. Checking tracked PIDs via Win32 (`acceptance_custody.identity`) or reusing one snapshot across the wait-loop exit and `teardown_receipt` would save another ~3–4 s.
- **Keep one Revit open across an agent's edit-check loop (the largest saving left, not started):** every queued check still pays about 60 s of set-up and 17 s of teardown, because each one starts and closes its own Revit at one frozen commit. No drive hot-reloads C# mid-run, which is why the emitter could be dropped; that says how agents verify today, not that hot reload has no value. A person verifies by editing and hot-reloading into an open session in seconds. `Drive.reload()` already brings an open run to the checkout's code, but nothing lets a queued job keep its seat and session while the agent edits, sends the next change and checks again. Measure first: how many queued checks are a rerun of the same drive after a C#-only change. If that share is large, add a held-session job (a seat for N minutes, changes sent in, `session hr` or restart to apply, `--hot-reload` kept on for it). Cost to weigh: the seat sits idle while the agent thinks, and a dialog or model state left by one check can fail the next.
