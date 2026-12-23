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
- Write a one-off live drive as a committed Python file that imports `tools/drive.py` (its docstring shows the shape). It owns setup, time limits, Host calls, document waits, C# scripts, evidence, the verdict and teardown, and stops at the first failed step, so never write those again.
- Verify the target binary/SHA before diagnosing, and batch any human-only live steps into one pre-verified checklist (using script files, not clipboard, in child sessions)—never drip-feed clicks across turns.
- One agent owns a native failure from diagnosis through fix to native re-check (unless running under `crusade` charters).

## Stack entrypoints

| Surface | Entrypoint |
|---|---|
| C# and Revit | `dotnet`; checkout-pinned `pe-revit` tool |
| Host and web | VitePlus (`vp`) or `ts/package.json` scripts |
| Pea and host ops | `pnpm --dir ts --filter @pe/pea pea` (checkout); installed `pea` shim (always installed; verify host URL first) |
| Browser proof | `pea browser` (`@pe/browser`); harness preview only to show the user a page |
| Windows Sandbox MSI | `python tools/release-sandbox/sandbox.py` (`start`, `exec`, `run`, `stop`, `status`) |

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

- **No mocked unit tests.** Do not add `vi.mock`/jsdom/wire-snapshot unit tests. Keep `deterministic` strictly for pure MEP math, pure geometry/validators, mechanical repo guards, and real Layer-swapped in-process harnesses (real `:memory:` SQLite, zero mocks). On Linux, prove runtime behavior with the real built `p3` server, real Chromium (`boot-smoke.ts` / `ts/tests/e2e/`), and the real SQLite crash loop; defer Revit and MSI proofs to `windows-desk`.

## Revit control plane

`dotnet tool run pe-revit -- guide [session|test]` is the SDK manual; `<family> --help` gives flags; `--json` gives envelopes.

- Run `test --plan` or `session start --plan` before the first Revit contact in a checkout.
- Never use `Stop-Process`, `taskkill`, or direct Revit launches. `pe-revit session` owns lifecycle.
- Never run raw `dotnet test` on Revit-backed projects; use `pe-revit test --project <P>`. (`dotnet build` and `publish` are safe beside a running session.)
- `--background` Revit sessions are made for agents and have automatic dialog handling and can only open documents headlessly (`guide session`). Background or not, the Revit window itself can only be headed.
- Hot reload (`session hr`) proves delivery, not behavior—re-run the behavior after it. Cold swaps discard unsaved edits.
- While fixing a live defect, keep one Revit open: run its drive with `--keep NAME` (`tools/drive.py`). The first pass sets up; each later pass hot reloads your C#, or restarts Revit when the edit needs it, then reopens a clean model copy and repeats the check. It works across separate dispatched jobs. Measured 2026-12-23 on a 200 MB project model: 37 s per hot reloaded edit, about 115 s with a restart or a fresh setup, plus about 30 s of dispatch. Tear down, then run the drive once without `--keep` on the final commit before landing.
- Never open a `.rvt` by file association while `session list` shows a controlled session (it joins the running session, including quarantined ones). Stop only session IDs you started, and confirm the user's Revit PID stays alive before and after.
- Never mutate installed product state without explicit user authority.
- The pinned `@pe/revit-client` package owns `pe-revit` argv and envelopes. Product code imports them from `@pe/host-contracts/pe-revit-contract`.
- Revit-backed drives use their own controlled session, a disposable model copy, and an isolated `PE_TOOLS_PRODUCT_HOME` (pass the same `PE_TOOLS_PRODUCT_HOME` to `pea script`).
- Use Revit 2026 for private add-in startup. The SDK loads only its own, the payload's and Revit's built-in add-ins by default on that year. Use `--all-addins` only when third-party add-ins are under test. Earlier years can report that private startup is unproven.
- Pass `--configuration <C>` on `session start` (or `tools/acceptance.py setup`) to build a named checkout configuration such as `Release.R25` (non-Debug configurations imply `--snapshot`; `--year` must match the configuration's Revit year, e.g. `--year 2025 --all-addins --configuration Release.R25`).

## Host, web, Pea, and machine admission

- Run `pea` scripts/ops or `pea --prompt` only after the SDK session is fresh and when product behavior is the target.
- `pnpm verify` (from `ts`) is the full-workspace CI checkpoint—run it on main/release candidates or substantial cross-cutting changes, not every child merge. It runs every stage even after a red, prints the command of each, and skips TLA+ when the same model inputs already passed on this machine (`--model-checks` forces them). During iteration, run affected package tests, focused reproducers, or `pnpm exec node scripts/gate.ts --fast` from `ts` (formatting, lint, Knip, catalog hash checks).
- On gate failure, diagnose and rerun the failed stage; keep raw logs in `.artifacts/` and surface only what changes the decision. Excuse a red as pre-existing only after verifying it fails on current base tip.
- **Capabilities and placement.** Portable work (TypeScript, Host, Web, codegen, headless browser, TLA+, guards, portable `.NET`) runs via `python .agents/skills/execute/machine.py run <kind> -- <command>` on any OS and prefers a Linux checkout on `ext4` (never `/mnt/c`). Revit tests (`pe-revit test`), live drives (`tools/acceptance.py`), WPF, MSI packaging, and signing need `windows-desk`: an interactive Windows session, not Session 0. `machine.py admit|run` for `revit-test`/`revit-drive`, or any kind with `--need windows-desk`, on a host without it prints one stdout line `NEEDS {"capability":"windows-desk","ref":"<HEAD sha>","argv":[...]}` and exits 5. `PE_HOST_ROLE=appliance` sends `suite` and `codegen` out the same way as `NEEDS {"capability":"linux",...}` unless `--here` is passed.
- **Exit 5 + `NEEDS` is the complete cross-host request.** Commit first: the request carries `ref`, never uncommitted edits. Pass the line to whatever dispatcher your environment provides; with none, report it verbatim and stop that step.
- **Local memory admission & worker cap (`machine.py run`).** `machine.py run` checks the kind's memory floor, lets one `suite` run per host at a time (a second waits up to `--wait`), cleans up child process trees/groups on exit, and requires `--owns-suite` for delegated full suites. It exports `PE_LOCAL_MAX_WORKERS` from `reservation.worker_cap()`: half the CPUs, at most one worker per 4 GiB, never under 2 (8 on 16 threads / 62 GiB); a positive value you set wins and `0` is uncapped. Vite test configs read it (`ts/tests/local-workers.ts`); `pnpm gate` and `pnpm verify` divide the CPUs between parallel stages instead (`ts/scripts/stages.ts`, `PE_STAGE_CPUS` lowers the total). On Windows, use `machine.py admit <kind>` for Revit work under SDK custody. Focused sub-10-second checks, installs, and single compiles need no admission. Stop everything your checkout started.
- **Releases always build on Blacksmith.** Push the pinned SHA to `candidate/installer/release-<version>`; `.github/workflows/installer-candidate.yml` compiles the release matrix and packs the installer on a Blacksmith Windows runner. Its `prove` job then runs `tools/release-sandbox/Lifecycle.ps1` there (about 6 minutes on 2 cores): clean install, installed tools, updates, rollback, uninstall, and upgrades from 0.7.42 and 0.7.47. Dispatch with `artifact_run_id` to prove an earlier candidate without packing. Read that result before spending `windows-desk` time: only Revit, Windows 11 trust prompts, a standard user and the live GitHub download of an update still need it. A `windows-desk` host only installs and drives the resulting artifact; packing an installer locally throttles the machine (owner, 2026-12-07).
- **Cloud check.** `.github/workflows/main-check.yml` runs on landings to `main` and by hand; branch pushes are free.
- Regenerate tracked generated artifacts in the commit that changes their source; checks never regenerate tracked files.
- Format with `pnpm exec node scripts/gate.ts --fmt` from `ts`: it formats only this checkout's changed files. Never hand a file list or a path to `vp fmt` yourself (2026-12-04: PowerShell split one filename into characters, `/` among them, and the formatter rewrote files across `C:\` for 42 minutes).
- Write source files with edit tools or git—never PowerShell `Set-Content`/`Out-File`/pipes (BOM/CRLF/codepage corruption on Windows).
- Don't fast-forward `main` in the root checkout while the user's dev session is running there unless asked.
- Run host/web dev servers in the background; read dynamic ports from the service receipt directory (`%LOCALAPPDATA%\Positive Energy\Pe.Tools\state\service\` on Windows; `~/.local/share/Positive Energy/Pe.Tools/state/service/` on Linux).
- Put structured CLI requests in a file, never shell quoting; end mutation scripts with an independent readback.
- Display images in T3 chat using markdown with forward slashes (`![x](/abs/path/out.png)`).

## Browser

- Browser proof uses `pea browser` (`pea browser guide` is the manual). Synthetic `element.click()`, store calls, or direct endpoints never stand in for real UI interaction.
- T3 preview tools are only for showing the user a page (they stall when hidden); drive automated lanes with headless `pea browser`. Computer Use is banned on this machine.
- Inside Windows Sandbox, use `python tools/release-sandbox/sandbox.py` (never bare `wsb start --config` expecting `<LogonCommand>`, and never ask the user to manually click UI in Sandbox when `pea browser` over `wsb exec -r ExistingLogin` can drive it hands-free). `sandbox.py` installs the pinned VC++ runtime unless `--skip-vc-redist` is given, turns off Smart App Control in the guest unless `--smart-app-control` is given (a release needs one `run` with it; owner, 2026-12-23), enforces zero host console popups (`CREATE_NO_WINDOW`), and guarantees clean `wsb stop` + zero `WindowsSandboxRemoteSession.exe` stragglers.
- Repeatable journeys live beside their product (`ts/products/ducts/web/journeys/f1-fans.ts` is the pattern) or under `ts/tests/e2e/`, run from `ts` via `node --import jiti/register products/ducts/web/journeys/f1-fans.ts --seed <n>` (or `--walk <n>`). Inspect console, network, and visible state.

## Worktrees

- Create worktrees as sibling directories (`git worktree add ../Pe.Tools-<slug> ...`)—never nested.
- Worktrees are cut from committed SHAs; commit and merge any rule/tool a child needs before launching.
- Remove worktrees or scratch dirs with `python tools/clean.py <path>`—never inline `Remove-Item` or `rm -rf` (triggers unanswerable approval prompts in Codex threads). It returns at once and deletes in the background. It refuses a worktree with uncommitted or untracked files, or detached commits nothing else points to, unless you pass `--force`.
- Prepare a fresh worktree with `mise run setup` from its root, on Windows or Linux: it wires the git hooks and the `.claude/skills` link, and installs `ts` dependencies from the lockfile, the test browser, and the SDK packages (never bare `pnpm install`; `vp` does not exist before this runs).
- Local SDK feed lives at `%USERPROFILE%\source\feeds\pe-revit-sdk` (or `sdk.feed` in `product.payloads.json`). Use `pe-revit sdk adopt <version>` (review `--plan` first); never copy/symlink feeds into worktrees.

## Evidence

- Capture complete output before filtering. Read JSON `diagnostics`, `result`, `nextSteps`, `related`, and `binary`—branch on diagnostic codes, not just exit codes.
- When state and output disagree, stop and diagnose the discrepancy instead of assuming it away.
