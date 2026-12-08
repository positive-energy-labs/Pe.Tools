# substrate ledger

The substrate is the declared set of tools, runtimes, tasks, env, and dotfiles that makes a Pe.Tools dev machine reproducible. mise is its base. The repo layer is `mise.toml` plus `tools/workstation.py` (`mise run setup`, `mise run doctor`); the personal layer is the private `kaitpw/config` repo. The 2026-12-07 cross-examination of the October plan against origin is in `.artifacts/reground-20261207/` (gitignored).

## Decided
- 2026-10-05, mise is the substrate. It landed 2026-12-06 as `mise.toml` plus the Python setup and doctor (`afa5f97f`), not as the October wave-3 plan.
- 2026-12-07, two layers. The repo `mise.toml` pins what the repo needs and wins inside the checkout. `kaitpw/config` (private) holds the personal layer per OS: tools, `[bootstrap.packages]`, and `[dotfiles]`; on Windows mise reads it in place through `MISE_CONFIG_DIR`. This replaces the 2026-10-05 plan of a user config plus a separate private dotfiles repo.
- 2026-12-07, mise owns Node, and the repo pins one exact version, 26.14.0, in `mise.toml`; CI, the installer build, and `docs/BUILD.md` read that one value. Global Vite+ is uninstalled, so the October Vite+-versus-mise kill test is moot. kaitpw: "choose latest and fix whats broken. or be honest about whats physics".
- 2026-12-07, a tool call never installs anything: `auto_install = false` in the personal layer (`kaitpw/config` `93e3fe0`). `paranoid = true` waits until worktree and crossing tooling run `mise trust`.
- 2026-12-07, on the Windows desk mise's python and java win: the system-wide Python 3.13 and Microsoft OpenJDK 21 are uninstalled. The Program Files .NET SDK stays, because Visual Studio and Revit work may need it.
- 2026-10-05, take toolchain upgrades and fix the repo and the environment to match. kaitpw: "forgoing these types of upgrades is how a repos goes stale and unmaintainable".
- 2026-10-05, tasks default to TypeScript, not PowerShell or Python. Several runners are expected, because the mise `github:` backend will manage some local tools and possibly libraries. kaitpw: "pwsh quoting never seems to work".
- 2026-12-07, `Pe.Revit.Sdk` lives in a private `positive-energy-labs` repo and publishes to that org's GitHub Packages feed; CI restores from it on Blacksmith runners. A nuget.org release is the final target, later.
- 2026-12-07, machines: the Windows Revit desk, the Linux/WSL workbench for portable work, and a second Windows machine (`DESKTOP-P9VI8IV`). The Mac is a T3 client for remote threads and holds no checkout; UI development there is an idea, not a plan. This replaces the 2026-10-05 scope of 1-2 Macs.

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
- The public Pe.Tools repo still serves commit `e58f8597` to anonymous readers. Its `eng/sdk-feed` holds 491 compiled SDK packages (707 MB, `0.1.0-beta.2` to `beta.129`). No branch, pull request, or fork points at it. Ask GitHub Support to purge it, or accept it.
- Revoke the OpenAI key in the `revit-api-mcp` arguments of `%APPDATA%\Code\User\mcp.json` (file dated 2025-08-17), and move that server behind an env-reading launcher. Confirm the `OPENAI_API_KEY` in user env is a different, live key.
- Land the Node 26.14.0 pin (branch `tooling/node26-pin`). Today `mise.toml` and two workflows say `24`, `installer-candidate.yml` says `26.1.0`, and `docs/BUILD.md` says 25.7.0+.
- Admin console on the desk: `winget uninstall Python.Python.3.13` and `Microsoft.OpenJDK.21`, clear the Machine `JAVA_HOME`, and drop `winget:Python.Python.3.13` from the `kaitpw/config` bootstrap list so it does not come back.
- Pick one PowerShell 7 owner on the desk. 7.7.0 is installed twice: mise's pinned copy, which wins on PATH, and the Store package that the bootstrap list also names. Scripts that run on a user's machine stay on Windows PowerShell 5.1, the only one Windows ships.
- `doctor` checks the PATH of a shell where mise is already active. On Windows it must read the Machine-then-User registry order, so it reports a system binary that shadows a mise pin.
- `setup` wires nothing per clone. Git hooks and the `.claude/skills` link come only from `python .agents/skills/check.py --fix`, which uses `mklink /J` and so works only on Windows. Make setup do both on every OS.
- Worktree locks may guard a fixed bug. On Git 2.56.1 a scratch repro of `git worktree remove` (plain and `--force`) left an ignored junction's target intact and left the folder behind; Git 2.49.0 emptied the target (October), and the 2026-12-03 incident predates this desk's Git upgrade that day. Re-run on a real pnpm tree and with PowerShell 5.1 `Remove-Item -Recurse`, then delete the `post-checkout` lock or keep it. The 31 T3-made worktrees carry no lock either way.
- No `mise.lock`: the `python`, `java`, and `dotnet` pins are ranges, so two machines can resolve different patch versions. Decide whether that matters.
- The setup and doctor are Python, against the 2026-10-05 TypeScript-tasks decision above. Rule on which stands.
- The personal layer pins python 3.15.2, which is not installed on the desk or the Mac, so every tool call outside a repo prints a warning. Install it or drop the pin.
- The tracked `nuget.config` names a Windows-only local feed path (`%USERPROFILE%\source\feeds\pe-revit-sdk`); on Linux `tools/workstation.py` writes a scratch config instead. Decide whether the tracked file points at GitHub Packages. Check the org's package storage against the free plan's 500 MB.
- Decide whether agent settings (Claude, Codex, editor configs, user skills) travel between machines. `kaitpw/config` tracks none of them today.
- Census `DESKTOP-P9VI8IV` once Claude Code is signed in there; confirm whether it is the second Revit desk.
- swell has not changed since 2026-10-16 (`8543304`). Owed before a loop can run: a `swell.config.ts`, an always-on machine to host it, pinned sensor tools, and the UI.
- fallow as a first sensor: `github:fallow-rs/fallow` 3.31.0 installed in 2.9 s and `fallow health --format json` over `ts/` took 2.4 s (2026-10-05). It writes a cache at `ts/.fallow`, which must be gitignored before it lands. No sensor tool is pinned yet.
- `docs/features/substrate/MAP.md` is the map of crusade `arch-floor-20261206` (ADR 0066), not of this ledger's subject. Move it to its owning feature, or delete it when that effort closes.

- Decide whether the atom inspector needs transient value capture that preserves idle-node disposal. [owed-20261119 tooling-3-015, 1 item]
- Decide whether the atom inspector needs a recomputation count that includes equal-value results. [owed-20261119 tooling-3-016, 1 item]
- Decide whether to add a visual dependency graph to the atom inspector. [owed-20261119 tooling-3-017, 1 item]
- Evaluate a read-only atom inspector export to Redux DevTools. [owed-20261119 tooling-3-018, 1 item]
- Recheck upstream atom inspector support at the six-month checkpoint from August 24. [owed-20261119 tooling-3-019, 1 item]
