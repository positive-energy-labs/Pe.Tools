# substrate ledger

The substrate is the declared set of tools, runtimes, tasks, env, and dotfiles that makes a Pe.Tools dev machine reproducible. mise is its base. The repo layer is `mise.toml` plus `tools/workstation.py` (`mise run setup`, `mise run doctor`); the personal layer is the private `kaitpw/config` repo. The 2026-12-07 cross-examination of the October plan against origin is in `.artifacts/reground-20261207/` (gitignored).

## Decided
- 2026-10-05, mise is the substrate. It landed 2026-12-06 as `mise.toml` plus the Python setup and doctor (`afa5f97f`), not as the October wave-3 plan.
- 2026-12-07, two layers. The repo `mise.toml` pins what the repo needs and wins inside the checkout. `kaitpw/config` (private) holds the personal layer per OS: tools, `[bootstrap.packages]`, and `[dotfiles]`; on Windows mise reads it in place through `MISE_CONFIG_DIR`. This replaces the 2026-10-05 plan of a user config plus a separate private dotfiles repo.
- 2026-12-07, mise owns Node, and the repo pins one exact version, 26.14.0, in `mise.toml`; CI and the installer build read that one value, and the installer refuses to pack on any other Node (#16; `docs/BUILD.md` "Node pin" holds the reasons and the Node 26.12+ jiti crash). Global Vite+ is uninstalled, so the October Vite+-versus-mise kill test is moot. kaitpw: "choose latest and fix whats broken. or be honest about whats physics".
- 2026-12-07, a tool call never installs anything: `auto_install = false` in the personal layer (`kaitpw/config` `93e3fe0`). `paranoid = true` waits until worktree and crossing tooling run `mise trust`.
- 2026-12-07, on the Windows desk mise owns Python, Java, and PowerShell 7. The system-wide Python 3.13, Microsoft OpenJDK 21, and the Store copy of PowerShell 7 are uninstalled and gone from the `kaitpw/config` bootstrap list (`0682070`). The Program Files .NET SDK stays, because Visual Studio and Revit work may need it. Scripts that run on a user's machine stay on Windows PowerShell 5.1, the only one Windows ships.
- 2026-10-05, take toolchain upgrades and fix the repo and the environment to match. kaitpw: "forgoing these types of upgrades is how a repos goes stale and unmaintainable".
- 2026-10-05, tasks default to TypeScript, not PowerShell or Python. Several runners are expected, because the mise `github:` backend will manage some local tools and possibly libraries. kaitpw: "pwsh quoting never seems to work".
- 2026-12-07, `Pe.Revit.Sdk` lives in a private `positive-energy-labs` repo and publishes to that org's GitHub Packages feed; CI restores from it on Blacksmith runners. A nuget.org release is the final target, later.
- 2026-12-07, the public repo keeps serving old commit `e58f8597`, whose `eng/sdk-feed` holds 491 compiled SDK packages (`0.1.0-beta.2` to `beta.129`). Accepted; no purge. kaitpw: "its not private bc i wanna hide".
- 2026-12-07, machines: the Windows Revit desk, the Linux/WSL workbench for portable work, and a second Windows machine (`DESKTOP-P9VI8IV`: Revit 2024 and 2025, no Pe.Tools product installed; censused and set up 2026-12-07 with doctor passing). The Mac is a T3 client for remote threads and holds no checkout; UI development there is an idea, not a plan. This replaces the 2026-10-05 scope of 1-2 Macs.
- 2026-12-07, owner ruling: `mise run setup` wires every clone's git hooks and `.claude/skills` link on every OS (a junction on Windows, a symlink elsewhere), through the one `clone_wiring` in `tools/workstation.py` that `doctor` reports and `.agents/skills/check.py` verifies; on Windows `doctor` also resolves each pinned tool over the saved Machine-then-User `Path`, warning when a system binary beats mise's shim and blocking when it misses the pin.
- 2026-12-07, new worktrees are no longer locked; `mise run doctor` blocks Git for Windows below 2.54.0 instead, the release whose `git worktree remove` stopped following junctions (git-for-windows/git#6151) into the shared pnpm store, and a Windows-only `tools/test_clean.py` test pins it. The `post-checkout` lock missed every worktree T3 Code made anyway.

- 2026-12-07, swell stays the factory, and it needs a UI. The `control` skill was deleted on purpose. kaitpw: "swell is the freshest relflection on my philosophy for a factory".
- 2026-09-18, sensors produce deterministic evidence; model-authored reports do not enter the error term.

## Tried & rejected
- 2026-09-18, count gates and setpoint arithmetic: sensor verdicts found them Goodhart bait; counts are gauges.
- 2026-09-18, SQLite, git notes, and an orphan log branch for re-derivable readings: they added sharing machinery without durable value.
- 2026-09-17, Temporal as first controller: it added a second state owner and determinism constraints to buy durable timers a log did not need.
- 2026-10-05, an `http:` mise tool that hydrates a zip of nupkgs as a folder feed. Restore fails repo-wide (MSB4236, NU1301) when `PE_FEED` is unset on a cold cache.
- 2026-10-05, dotagents for skills distribution. It needs file symlinks, and Developer Mode is off.
- 2026-10-05, a git submodule for the public config fragment. `mise bootstrap --adopt` leaves the submodule empty.
- 2026-10-05, env-var-only isolation for agent trials of mise and Vite+. vp 1.0.0 ignores `VP_HOME` and wrote the real `~/.vite-plus`; a shim call without `MISE_*` installed into the real `%LOCALAPPDATA%\mise`.

- 2026-10-05, `trusted_config_paths = ["~/source/repos"]` as the trust posture. In normal mode a hostile clone in `%TEMP%` showed `untrusted` and its `_.source` script still ran on the first shim call; mise then recorded the clone as trusted. The setting only matters with `paranoid = true`. Also `.explore/` clones live inside Pe.Tools, so any path root includes them. PROVEN[trial, `.artifacts/runs/mise-trial-20261005/exp-trust`, bd50cb55, 2026-10-05].
- 2026-10-05, `not_found_auto_install = false` as the defense against a shim installing into a fresh data dir. The shim still installed jq in 1.1 s. `auto_install = false` (`MISE_AUTO_INSTALL=0`) is the switch that works: the shim warns and falls through to PATH. PROVEN[trial, `exp-autoinstall`, 2026-10-05].
- 2026-10-05, the registry name `tokei`. Its default backend is cargo and needs rust. `github:XAMPPRocky/tokei` installs the release exe in 1.3 s.
- 2026-12-07, the October wave-3 plan as written (a locked 3-platform `mise.lock`, TypeScript file tasks, the PowerShell MSI, `path-fix.ps1`). None of it landed; the December setup replaced it, and the trial branches and trial folder are gone.

## Owed
- On `DESKTOP-P9VI8IV` the Program Files `dotnet` has runtimes but no SDK and beats mise's copy in a shell that does not load the profile, and global Vite+ 1.0.0 is still installed. Doctor's `PATH dotnet` row blocks there until one of them changes.
- No `mise.lock`: the `python`, `java`, and `dotnet` pins are ranges, so two machines can resolve different patch versions. Decide whether that matters.
- The setup and doctor are Python, against the 2026-10-05 TypeScript-tasks decision above. Rule on which stands.
- The Mac's personal layer pins python 3.15.2 and bat but has neither installed; run `mise install` there.
- The tracked `nuget.config` names a Windows-only local feed path (`%USERPROFILE%\source\feeds\pe-revit-sdk`); on Linux `tools/workstation.py` writes a scratch config instead. Decide whether the tracked file points at GitHub Packages. Check the org's package storage against the free plan's 500 MB.
- Decide whether agent settings (Claude, Codex, editor configs, user skills) travel between machines. `kaitpw/config` tracks none of them today.
- swell has not changed since 2026-10-16 (`8543304`). Owed before a loop can run: a `swell.config.ts`, an always-on machine to host it, pinned sensor tools, and the UI.
- fallow as a first sensor: `github:fallow-rs/fallow` 3.31.0 installed in 2.9 s and `fallow health --format json` over `ts/` took 2.4 s (2026-10-05). It writes a cache at `ts/.fallow`, which must be gitignored before it lands. No sensor tool is pinned yet.
- `docs/features/substrate/MAP.md` is the map of crusade `arch-floor-20261206` (ADR 0066), not of this ledger's subject. Move it to its owning feature, or delete it when that effort closes.

- Decide whether the atom inspector needs transient value capture that preserves idle-node disposal. [owed-20261119 tooling-3-015, 1 item]
- Decide whether the atom inspector needs a recomputation count that includes equal-value results. [owed-20261119 tooling-3-016, 1 item]
- Decide whether to add a visual dependency graph to the atom inspector. [owed-20261119 tooling-3-017, 1 item]
- Evaluate a read-only atom inspector export to Redux DevTools. [owed-20261119 tooling-3-018, 1 item]
- Recheck upstream atom inspector support at the six-month checkpoint from August 24. [owed-20261119 tooling-3-019, 1 item]
