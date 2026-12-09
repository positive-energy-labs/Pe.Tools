---
name: execute
description: "How code runs, builds, tests, and proves claims in Pe.Tools. Trigger on \"run\", \"test\", \"build\", \"prove it\", \"which lane\", \"worktree\", \"spin up\", \"dev server\", \"background this\", or before a Revit session, browser check, long process, or proof claim."
scope: repo
---
# Execute

Pe.Tools has custom Revit, host, browser, and memory-admission tooling. Always verify on a lane that can actually falsify your claim, and record the exact checkout, commit, command, binary/session, and observed output.

## Before running

- State what you are claiming and which proof lane tests it.
- Use an explicit working directory. Check checkout/commit before stateful runs, and verify which binary/host lane a CLI resolved.
- Prefer repo commands, then the tool's own `guide` or `--help`. Check `AGENTS.md` Tooling Footguns for PowerShell and Git Bash traps.
- Native claims (Revit, tray, installed host) run through `tools/acceptance.py` (setup, probe, census, teardown; dev setup is backend-only by default, add `--web` for browser proof). Read its docstring and record SDK calls under the run's `ev/`.
- Verify the target binary/SHA before diagnosing, and batch any human-only live steps into one pre-verified checklist (using script files, not clipboard, in child sessions)—never drip-feed clicks across turns.
- One agent owns a native failure from diagnosis through fix to native re-check (unless running under `crusade` charters).

## Stack entrypoints

| Surface | Entrypoint |
|---|---|
| C# and Revit | `dotnet`; checkout-pinned `pe-revit` tool |
| Host and web | VitePlus (`vp`) or `ts/package.json` scripts |
| Pea and host ops | `pea` (verify checkout and host URL first) |
| Browser proof | `pea browser` (`@pe/browser`); harness preview only to show the user a page |

**Subagents:** Always through T3 `delegate_task` if available (`mode: "async"` default; `mode: "wait"` only when blocking the current turn). Rely on completion wakes—never poll (`delegate` owns model and effort routing). This holds across machines too: a child that needs its own checkout there makes one (see "Crossing machines" below).

## Proof lanes

| Lane | Proves | Does not prove |
|---|---|---|
| deterministic | pure behavior over controlled inputs | Revit, installed bytes, or browser behavior |
| compile | checkout compiles | runtime behavior or deployment |
| artifact | package or generated file shape | installation or execution |
| fresh | Revit-backed test in ephemeral controlled Revit | an existing durable session |
| attached | test in a named existing controlled session | fresh boot or installed bytes |
| session | behavior in a named durable controlled Revit (`dev` or `installed`) | another session or payload lane |
| installed | product-root or MSI behavior | checkout bytes |
| browser | rendered and interactive route in real browser | Revit mutation, unless receipt proves it |
| visual | rendered frame labeled against real IDs/tokens | behavior or data not drawn |
| static decompile | shipped code contents | runtime behavior |

HTTP responses, source reads, screenshots, logs, and hot-reload verdicts are evidence *inside* a lane—none elevates a lower lane into a higher one.

## Revit control plane

`dotnet tool run pe-revit -- guide [session|test]` is the SDK manual; `<family> --help` gives flags; `--json` gives envelopes.

- Run `test --plan` or `session start --plan` before the first Revit contact in a checkout.
- Never use `Stop-Process`, `taskkill`, or direct Revit launches. `pe-revit session` owns lifecycle.
- Never run raw `dotnet test` on Revit-backed projects; use `pe-revit test --project <P>`. (`dotnet build` and `publish` are safe beside a running session.)
- `--background` Revit sessions are made for agents and have automatic dialog handling and can only open documents headlessly (`guide session`). Background or not, the Revit window itself can only be headed.
- Hot reload (`session hr`) proves delivery, not behavior—re-run the behavior after it. Cold swaps discard unsaved edits.
- Never open a `.rvt` by file association while `session list` shows a controlled session (it joins the running session, including quarantined ones). Stop only session IDs you started, and confirm the user's Revit PID stays alive before and after.
- Never mutate installed product state without explicit user authority.
- The pinned `@pe/revit-client` package owns `pe-revit` argv and envelopes. Product code imports them from `@pe/host-contracts/pe-revit-contract`.
- Revit-backed drives use their own controlled session, a disposable model copy, and an isolated `PE_TOOLS_PRODUCT_HOME` (pass the same `PE_TOOLS_PRODUCT_HOME` to `pea script`).
- Unattended runs on the owner's desk machine: letting the display turn off locks Windows at the PIN prompt on wake (2026-12-01). Keep the display timeout at "never". Before a live drive, check `Get-Process LockApp,LogonUI`; if `LogonUI` is running, or `LockApp` has running threads, the desk is locked, so report "display blocked" and launch nothing. A `LockApp` whose threads are all suspended is a leftover from an earlier unlock, not a lock (seen 2026-12-07 beside an Active console session in `quser`). If neither `LockApp` nor `LogonUI` is running and only the ASUS screensaver is active, gently nudging the cursor wakes the display before launching a live Revit drive.
- Use Revit 2026 for private add-in startup. The SDK loads only its own, the payload's and Revit's built-in add-ins by default on that year. Use `--all-addins` only when third-party add-ins are under test. Earlier years can report that private startup is unproven.

## Host, web, Pea, and machine admission

- Run `pea` scripts/ops or `pea --prompt` only after the SDK session is fresh and when product behavior is the target.
- `pnpm verify` (from `ts`) is the full-workspace CI checkpoint—run it on main/release candidates or substantial cross-cutting changes, not every child merge. During iteration, run affected package tests, focused reproducers, or `pnpm exec node scripts/gate.ts --fast` from `ts` (formatting, lint, Knip, catalog hash checks).
- On gate failure, diagnose and rerun the failed stage; keep raw logs in `.artifacts/` and surface only what changes the decision. Excuse a red as pre-existing only after verifying it fails on current base tip.
- **Cross-OS placement: workbench and Revit desk.** Portable work (TypeScript, Host, Web, codegen, headless browser, TLA+, guards, portable `.NET`) runs via `python .agents/skills/execute/machine.py run <kind> -- <command>` on any OS, but belongs on the workbench: a Linux or WSL checkout (`ext4`, never `/mnt/c`). Windows is the Revit desk—Revit tests (`pe-revit test`), live drives (`tools/acceptance.py`), WPF, MSI packaging, and signing—so keep worktree fan-outs and suites off it (owner ruling 2026-12-07). When `t3_environment_links` lists a Linux checkout, root crusades, fan-outs, and worktree writers there. Blacksmith offload (`place.py` / `placement.toml`) is opt-in only—do not burn CI offload minutes from a local Linux/WSL box.
- **Crossing machines (proven both directions 2026-12-07).** Push the commit first; every brief names the branch/SHA, never a local path. Default to a subagent: `delegate_task` with `target.environmentId`, that machine's `projectId` (`t3_project_list` with its `environmentId`), and a model it is signed in to (`orchestrator_capabilities` with its `environmentId`). It starts in that machine's main checkout, and T3 rejects `isolation: "worktree"` there, so a child that writes code makes its own worktree. Brief it to: `git fetch`, then `git worktree add ../<Repo>-<slug> -b <branch> origin/<base>` (sibling of the main checkout); run the repo's setup there (`mise run setup` in Pe.Tools); work only there, and stop if `git rev-parse --show-toplevel` is not that path; push its branch; then remove the worktree with Pe.Tools `python tools/clean.py <path>` and return its evidence in the reply. If Windows still holds the folder, report the path instead of retrying. The subagent wakes you on completion like any other. Start a top-level worktree thread (`t3_thread_launch` with `workspaceStrategy: {type: "worktree", baseRef: "origin/<branch>", startFromOrigin: true}`) only when the owner will watch or drive the work in T3. The owner wants to see only what they need (2026-12-07). Such a thread does not wake you (`t3_thread_wait`, 45 s cap, then `t3_thread_read`), and it cannot delete its own checkout. Machine missing from `t3_environment_links`? Link it from a shell, not the pairing card: on the target run `t3 pair --ttl 10m`, write one `<url> <pairing-code>` line to a private file, run `t3 environment link --from <file> --access full-access` on the caller, and delete the file (`t3` is `~/.t3/bin/t3.cmd` on Windows, `~/.t3/wsl-runtime/sha256-*/t3` in WSL). Never put the code in chat.
- **Local memory admission & worker cap (`machine.py run`).** `machine.py run` checks available memory, enforces a CPU-safe local Vitest worker cap (`PE_LOCAL_MAX_WORKERS=4`), cleans up child process trees/groups on exit, and requires `--owns-suite` for delegated full suites. On Windows, use `machine.py admit <kind>` for Revit work under SDK custody. Focused sub-10-second checks, installs, and single compiles need no admission. Stop everything your checkout started.
- **Releases always build on Blacksmith.** Push the pinned SHA to `candidate/installer/release-<version>`; `.github/workflows/installer-candidate.yml` compiles the release matrix and packs the installer on a Blacksmith Windows runner. A desk only installs and drives the resulting artifact; packing an installer locally throttles the owner's machine (owner, 2026-12-07).
- **Cloud check.** `.github/workflows/main-check.yml` runs on landings to `main` and by hand; branch pushes are free.
- **Opt-in Blacksmith offload (`place.py`).** For everything except releases: only active when a runner label is configured in `placement.toml`. When enabled, `--plan` prints placement, `--here` forces local, `--collect <glob>` returns checkout-relative files (max 1 GiB), and `place.py sweep` cleans stale `offload/*` branches after two hours. Never transfer signing material.
- Regenerate tracked generated artifacts in the commit that changes their source; checks never regenerate tracked files.
- Format with `pnpm exec node scripts/gate.ts --fmt` from `ts`: it formats only this checkout's changed files. Never hand a file list or a path to `vp fmt` yourself (2026-12-04: PowerShell split one filename into characters, `/` among them, and the formatter rewrote files across `C:\` for 42 minutes).
- Write source files with edit tools or git—never PowerShell `Set-Content`/`Out-File`/pipes (BOM/CRLF/codepage corruption on Windows).
- Don't fast-forward `main` in the root checkout while the user's dev session is running there unless asked.
- Run host/web dev servers in the background; read dynamic ports from the service receipt directory (`%LOCALAPPDATA%\Positive Energy\Pe.Tools\state\service\` on Windows; `~/.local/share/Positive Energy/Pe.Tools/state/service/` on Linux).
- Put structured CLI requests in a file, never shell quoting; end mutation scripts with an independent readback.
- Check Claude/Codex usage meters (read-only) with `python .agents/skills/execute/meter.py`.
- Display images in T3 chat using markdown with forward slashes (`![x](/abs/path/out.png)`).

## Browser

- Browser proof uses `pea browser` (`pea browser guide` is the manual). Synthetic `element.click()`, store calls, or direct endpoints never stand in for real UI interaction.
- T3 preview tools are only for showing the user a page (they stall when hidden); drive automated lanes with headless `pea browser`. Computer Use is banned on this machine.
- Repeatable journeys live under `ts/tests/e2e/` (`f1-fans.ts` is the pattern), run from `ts` via `node --import jiti/register tests/e2e/<journey>.ts --seed <n>` (or `--walk <n>`). Inspect console, network, and visible state.

## Worktrees

- Create worktrees as sibling directories (`git worktree add ../Pe.Tools-<slug> ...`)—never nested.
- Worktrees are cut from committed SHAs; commit and merge any rule/tool a child needs before launching.
- Remove worktrees or scratch dirs with `python tools/clean.py <path>`—never inline `Remove-Item` or `rm -rf` (triggers unanswerable approval prompts in Codex threads). It returns at once and deletes in the background. It refuses a worktree with uncommitted or untracked files, or detached commits nothing else points to, unless you pass `--force`.
- Prepare a fresh worktree with `mise run setup` from its root, on Windows or Linux: it wires the git hooks and the `.claude/skills` link, and installs `ts` dependencies from the lockfile, the test browser, and the SDK packages (never bare `pnpm install`; `vp` does not exist before this runs).
- Local SDK feed lives at `%USERPROFILE%\source\feeds\pe-revit-sdk` (or `sdk.feed` in `product.payloads.json`). Use `pe-revit sdk adopt <version>` (review `--plan` first); never copy/symlink feeds into worktrees.

## Evidence

- Capture complete output before filtering. Read JSON `diagnostics`, `result`, `nextSteps`, `related`, and `binary`—branch on diagnostic codes, not just exit codes.
- When state and output disagree, stop and diagnose the discrepancy instead of assuming it away.
