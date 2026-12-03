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

**Subagents:** Always through T3 `delegate_task` if available (`mode: "async"` default; `mode: "wait"` only when blocking the current turn). Rely on completion wakes—never poll (`delegate` owns model and effort routing).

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
- `ts/packages/host-contracts/src/vendor/generated/pe-revit-contract.ts` owns `pe-revit` argv and envelopes—do not hand-write them.
- Revit-backed drives use their own controlled session, a disposable model copy, and an isolated `PE_TOOLS_PRODUCT_HOME` (pass the same `PE_TOOLS_PRODUCT_HOME` to `pea script`).
- Unattended runs on the owner's desk machine: letting the display turn off locks Windows at the PIN prompt on wake (2026-12-01). Keep the display timeout at "never". Before a live drive, check `Get-Process LockApp,LogonUI`; if either is running, the desk is locked, so report "display blocked" and launch nothing.
- Agent-driven Revit sessions default to `--quarantine` unless third-party add-ins are specifically under test (`--quarantine` disables third-party add-ins across sessions of one Revit year and restores them when the last session stops; if the last holder crashes, run any session start/stop/restart to restore them—`session list` does not).

## Host, web, Pea, and machine admission

- Run `pea` scripts/ops or `pea --prompt` only after the SDK session is fresh and when product behavior is the target.
- `pnpm verify` (from `ts`) is the full-workspace CI checkpoint—run it on main/release candidates or substantial cross-cutting changes, not every child merge. During iteration, run affected package tests, focused reproducers, or `node scripts/gate.ts --fast` (formatting, lint, Knip, catalog hash checks).
- On gate failure, diagnose and rerun the failed stage; keep raw logs in `.artifacts/` and surface only what changes the decision. Excuse a red as pre-existing only after verifying it fails on current base tip.
- **Placement (remote by default).** Suites, codegen checks, and headless browser runs default to Blacksmith Linux via `python .agents/skills/execute/machine.py run <kind> -- <command>`. Use `--needs windows` for Windows-semantic commands and candidate `pnpm verify`, `--needs anywhere` for portable work, and `--here` for local writes or desk dependencies. Revit stays on the desk under SDK custody. `--plan` prints the choice without starting work. From a `Pe.Revit.Sdk` worktree, invoke the Pe.Tools `machine.py` by absolute path with the same flags.
- **Local desk memory admission & worker cap (`--here`, `desk`, `revit-*`).** When a command stays on the desk, `machine.py run` reserves memory, enforces a CPU-safe local Vitest worker cap (`PE_LOCAL_MAX_WORKERS=4`), and requires `--owns-suite` for delegated local desk suites (not required when offloading to Blacksmith). Use `machine.py admit <kind>` for Revit work under SDK custody. Focused sub-10-second checks, installs, and single compiles need no admission. Stop everything your checkout started.
- Repeat `--collect <checkout-relative-glob>` before `--` to return build outputs after the command exits, within a 1 GiB total. The artifact follows repository visibility and expires after one day. Collection rejects outside paths, credential files, and signing files.
- `dotnet run --project build -- pack installer` requires extra setup on Blacksmith Windows. The proof used WiX, Node 26, SDK restores for all four Revit configurations, and a development signing certificate generated on the runner. Offload never transfers signing material. Build installable MSIs on the desk.
- Offload publishes tracked changes and the command on a short-lived `offload/<id>` branch on the checkout's origin. It fails fast on untracked files under either repo's guarded source and test paths or the command directory (`git add -N <file>` to include them, or `--allow-untracked` to skip) and reuses an identical passing `(tree_sha, needs, cwd, argv)` receipt unless `--force` is passed. Keep credentials out of the snapshot and command. Write reports under `PE_OFFLOAD_DIR` to retrieve them in `.artifacts/offload/<id>/` with `.run.json` (`exit_code` and the local `machine.py run` exit code are authoritative). Compare failures with known reds in the active run's BACKLOG. Use `place.py sweep --plan` and `place.py sweep` to clean up branches left by interrupted runs after two hours.
- **Warm Linux Testbox vs. push offload:** Use a warm Testbox (one box per writer, never shared, always stopped on exit) for repeated edit-test loops on 1 to ~5 Linux-compatible Host/TS files (~20 seconds median); use Blacksmith push offload for one-shot package suites, codegen checks, headless browser runs, and `--needs windows` proofs.
  From the checkout root in WSL or Linux, warm `host-testbox.yml` at the same commit, then use the box ID and the job's SSH host and port.
  ```bash
  python3 .agents/skills/execute/testbox-sync.py "$box_id" "$host" "$ssh_port" -- \
    bash -c 'cd ts/apps/host && vp test run tests/ducts/product-home.test.ts --maxWorkers=4'
  blacksmith testbox stop --id "$box_id"
  ```
- Regenerate tracked generated artifacts in the commit that changes their source; checks never regenerate tracked files.
- Write source files with edit tools or git—never PowerShell `Set-Content`/`Out-File`/pipes (BOM/CRLF/codepage corruption).
- Don't fast-forward `main` in the root checkout while the user's dev session is running there unless asked.
- Run host/web dev servers in the background; read dynamic ports from `%LOCALAPPDATA%\Positive Energy\Pe.Tools\state\service\`.
- Put structured CLI requests in a file, never PowerShell quoting; end mutation scripts with an independent readback.
- Check Claude/Codex usage meters (read-only) with `python .agents/skills/execute/meter.py`.
- Display images in T3 chat using markdown with forward slashes (`![x](C:/Users/.../out.png)`).

## Browser

- Browser proof uses `pea browser` (`pea browser guide` is the manual). Synthetic `element.click()`, store calls, or direct endpoints never stand in for real UI interaction.
- T3 preview tools are only for showing the user a page (they stall when hidden); drive automated lanes with headless `pea browser`. Computer Use is banned on this machine.
- Repeatable journeys live under `ts/tests/e2e/` (`f1-fans.ts` is the pattern), run from `ts` via `node --import jiti/register tests/e2e/<journey>.ts --seed <n>` (or `--walk <n>`). Inspect console, network, and visible state.

## Worktrees

- Create worktrees as sibling directories (`git worktree add ../Pe.Tools-<slug> ...`)—never nested.
- Worktrees are cut from committed SHAs; commit and merge any rule/tool a child needs before launching.
- Remove worktrees or scratch dirs with `python tools/clean.py <path>`—never inline `Remove-Item` or `rm -rf` (triggers unanswerable approval prompts in Codex threads). It returns at once and deletes in the background. It refuses a worktree with uncommitted or untracked files, or detached commits nothing else points to, unless you pass `--force`.
- Install dependencies in a fresh worktree from `ts` with `vp i --frozen-lockfile --prefer-offline` (never bare `pnpm install`).
- Local SDK feed lives at `%USERPROFILE%\source\feeds\pe-revit-sdk` (or `sdk.feed` in `product.payloads.json`). Use `pe-revit sdk adopt <version>` (review `--plan` first); never copy/symlink feeds into worktrees.

## Evidence

- Capture complete output before filtering. Read JSON `diagnostics`, `result`, `nextSteps`, `related`, and `binary`—branch on diagnostic codes, not just exit codes.
- When state and output disagree, stop and diagnose the discrepancy instead of assuming it away.
