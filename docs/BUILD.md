# Pe.Tools Build and Runtime Decisions

This document is the repo-level decision record for build, package, runtime, and Revit proof lanes. It intentionally explains why the lanes are separate more than it tries to be a complete runbook.

Keep detailed workflow behavior in the owning package docs, repo skills, or the tooling itself. `BUILD.md` should preserve the durable mental model future agents need before they choose a command.

## Core decision

Desktop window launches share the native [PwaLauncher](../dotnet/Pe.Host.Tray/PwaLauncher.cs):
`Pe.Host.Tray.exe --launch-window <local frontend URL>` resolves an actual Edge app registration
or opens its install surface. The source host waits for its own Vite redirect before passing the
URL; the installed host uses its packaged `tray/Pe.Host.Tray.exe`. Missing/unavailable launchers
refuse rather than silently creating an uninstalled `--app` window. Build-time app identity and
real OS registration are separate evidence; an app-ID hash alone never proves installation.

The development tray is a checkout-owned native shell over the Vite frontend and source host,
not an installed runtime. [tools/dev-tray.ps1](../tools/dev-tray.ps1) creates or attaches the pair;
`-CreateShortcut` installs a distinct Pe.Tools Dev Tray Start shortcut. Repeated launch reveals the
same checkout window. `-Stop` and `-Restart` retire only the identity-verified native child and
its tray supervisor, preserving an already-running host/frontend. The supervisor keeps the
frontend origin and backend service receipt separate and revalidates both incarnations.
Both retirement switches refuse while the original host reports running or waiting Pea turns,
or when that reading is unavailable; `-Force` explicitly overrides the check. Announce any dev
tray or host restart before acting, including an idle restart: the owner may be using the window.
Build and native launch evidence do not prove backend restart recovery or installed behavior.

PWA identity belongs to the lane's origin, not the process: two stable apps per lane.
The current installed host prefers `http://127.0.0.1:5180` with manifest `id: /`.
If a foreign process holds that port, the host binds a free port and the PWA uses the bound origin.
The [host ledger](features/host/LEDGER.md#decided) records the fixed port for the next release.
Dev uses `http://127.0.0.1:5175` with
`id: /?dev=e342bc78d3d4`, and the MAIN checkout (its `.git` is a directory) keeps that port. A linked
worktree takes a stable slot in 5200-5999 hashed from its dev host's service name
(`devFrontendPort`), so worktrees run beside main; a collision walks to the next free port and
`dev.ts` records the origin that actually bound, which is the only origin the host's
`identity.origin` accepts. The backend keeps its SDK-owned dynamic port.

For browser proof, a worktree may explicitly borrow another checkout's host reads. Set
`PE_WEB_READ_HOST_CHECKOUT` to that checkout root and `PE_TOOLS_HOST_BASE_URL` to its receipt's
loopback origin, then run `vp dev --port <free-port>` from `ts/apps/web`. This starts only Vite.
The frontend binds its API marker to the named host and rebases admitted reads to that host's
origin. Its middleware admits `POST /call` from generated C# safety metadata: `intent: Read`
and `usesTransactions: false`. Unknown operations, mutations, transaction previews, cancellation,
host lifecycle and bridge sockets are refused before forwarding. Read adapters use their canonical
read contracts; parameter-link apply previews and temporary-placement family matrices remain refused.
Declared GET reads include captures. Document requests reach the app before API routing, including
`/family`, `/families`, `/schedules`, `/ops` and `/captures`. Normal source identity and
host takeover checks remain unchanged. The route's `target` uses the current bridge attachment
id from the inventory, not the SDK session alias. This proves worktree web behavior against
the host's loaded payload, not fresh worktree C# or host code. See
[dev-proxy.ts](../ts/apps/web/dev-proxy.ts) for the enforced boundary.

The same boundary runs in production preview. Build with the borrowed host environment set so the
bundle retains that host's service identity; an ordinary distributable build still binds `host`.
From the worktree's `ts/apps/web`, these commands start no host or Revit process. Run `vp build`
there directly: `vp run --filter @pe/web build` from the root drops `PE_WEB_READ_HOST_CHECKOUT`,
and the bundle binds `host`, so the checkout host answers 403 `runtime.owner-mismatch` (two
agents, 2026-10-28):

```powershell
$env:PE_WEB_READ_HOST_CHECKOUT = 'C:/Users/kaitp/source/repos/Pe.Tools'
$hostReceipt = Get-Content "$env:LOCALAPPDATA/Positive Energy/Pe.Tools/state/service/host-source-e342bc78d3d4.json" | ConvertFrom-Json
$env:PE_TOOLS_HOST_BASE_URL = "http://127.0.0.1:$($hostReceipt.port)"
Remove-Item Env:PE_TOOLS_HOST_SERVICE_NAME -ErrorAction SilentlyContinue
vp dev --port 5204 --strictPort
# Stop that frontend before using the same port for preview.
vp build
vp preview --port 5204 --strictPort
```

TanStack's SPA prerender remains enabled: it emits `dist/client/index.html`. Use the default `dist`
root for preview: TanStack also locates its built server under `dist/server`; overriding `--outDir`
to `dist/client` breaks that lookup. The pinned toolchain built the shell successfully on 2026-10-23; no prerender
disable was required. Preview verifies the built browser assets against the borrowed host's loaded
payload. It does not verify fresh worktree host or C# bytes. Browser page/target publication and Work
writes are also refused; deep links can inspect existing readings, but this lane cannot certify
workflows that require those writes. A family editor must already be open for live `family.capture`;
the project document is not a substitute.

The full PWA entries are **Pe.Tools** and **Pe.Tools Dev**. Their separate compact launchers are
**Pe.Tools Tray** and **Pe.Tools Dev Tray**. The next MSI authors `Pe.Tools Tray` with
`Pe.Host.exe --show-tray`; it starts the claim-owned tray or forwards to its existing owner.
Native forwarding appends `--show [--route <canonical path>]` to verified parent/service arguments
or `--dev --supervisor-file <absolute path>`. Tray menu, startup and forwarding use one show path.
`tools/dev-tray.ps1` shows the Dev tray; `-Window` bootstraps the dev host and opens its PWA.
The Edge-authored PWA Start entry itself depends on the background host; it cannot bootstrap a
stopped host. Edge MSIX and registry-style PWA registrations are both read without changing them.

A terminal build, a packaged artifact, a running Revit session, and an installed product are different authorities. Do not let one claim stand in for another.

The practical rule is:

> A successful `dotnet build` proves source compilation. It does not prove that any running Revit session loaded the bytes it produced.

This separation exists because Revit, hot reload, package-local outputs, isolated build outputs, installed roots, and test-owned Revit processes all have different ownership and failure modes. Collapsing them into one “build succeeded” claim creates stale-runtime bugs that are expensive to diagnose.

## Why the lanes exist

| Lane              | Decision                                                                    | Why it exists                                                                                                                | What it proves                                                                                            |
| ----------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **compile**       | Ordinary terminal `dotnet build` is the safe default.                       | Most source work should not touch Revit, installed files, or a session's hot-reload baseline.                                | The selected package compiles into isolated `.artifacts/...` outputs.                                     |
| **artifact**      | `./build` owns bundle, appbundle, MSI, payload, and release artifact shape. | Packaging needs consistent repo-local topology and generated manifests, not ad hoc project builds.                           | Durable artifacts were staged under `.artifacts/packages/...`.                                            |
| **deterministic** | `pe-revit test --project <P>` on a year-neutral project.                    | Most suites need no Revit, and the rung comes from the project — so it is the same on a build agent with no Revit installed. | Behavior with no Revit, no year lease, no process to own.                                                 |
| **fresh**         | `pe-revit test --project <P>` on a Revit-backed project.                    | The user's session is expensive, slow to recover, likely stale, and usually not the thing under test.                        | Behavior in one ephemeral controlled Revit on the installed payload.                                      |
| **attached**      | `pe-revit test --project <P> --attach [--id N]`.                            | Only a running session can prove session, document, and loaded-assembly state; MSBuild success cannot be read as that.       | Behavior inside one named controlled session, converged first.                                            |
| **session**       | `pe-revit session start` for a durable controlled Revit.                    | Worktree, experimental, and end-user proof each want a Revit that outlives one command.                                      | Behavior in a controlled session — name its lane, `dev` or `installed`, because they run different bytes. |
| **installed**     | Installed behavior must be validated from installed roots.                  | MSI/product roots and dev/runtime roots intentionally differ.                                                                | Installed bootstrap/runtime behavior, not source or session behavior.                                     |

Deterministic, fresh, and attached are RUNGS `pe-revit test` picks from the project and discloses — not verbs you type. `pe-revit test --plan --project <P>` prints the rung and why. A Revit-backed claim also names the session's custody, `controlled` or `observed`, per ADR 0008.

## Product context decision

The pea product tools keep narrow repo-specific context because this environment is unusually easy to misread:

- Revit and the IDE are long-lived user processes.
- Hot reload can report success without proving the loaded Revit assembly graph is behaviorally fresh.
- Host reachability, Revit bridge connectivity, active documents, and log deltas are separate facts.
- A Revit-backed test can own an ephemeral process or attach to an existing session; those are not interchangeable.
- Source-linked `pea`, installed `pea`, dev `Pe.Host`, and installed `Pe.Host` are different runtime roots.

The SDK encodes custody, session lifecycle, rung selection, materialization, and explicit proof/does-not-prove language. The pea tools add the product context around that: `pe_find` ranks one capability catalog, `pe_read` runs a non-mutating row, `pe_do` runs any row under approval, and `pea --prompt` gives black-box Pea feedback.

That does not make `BUILD.md` a tool manual. The durable decision is: **when the claim depends on current Revit state, drive it with `pe-revit session` and `pe-revit test` instead of reproducing that orchestration by hand or resurrecting removed `pe-dev` commands; use the pea tools only when Pea status/logs or product probes should accompany the proof.** For how those verbs behave — flags, refusal codes, the resolver's five states — run `pe-revit guide session` and `pe-revit guide test`. This doc never restates them: a repo copy of an SDK flag is a cache that rots.

## Environment limitations this repo designs around

- **Windows dotnet state can be poisoned.** Missing core Windows environment variables can break NuGet/MSBuild restore with errors such as `Value cannot be null. (Parameter 'path1')`. The build tool detects this and points to `tools/dotnet-sandbox-safe.ps1`; recovery notes live in that script's comment header.
- **Revit process startup is expensive.** A cold start is 90-300s. Avoid touching a session unless its UI/document state is the subject of proof.
- **HR sessions are disposable development state.** A cold HR restart discards unsaved edits and reopens all recoverable open documents, including documents opened outside the CLI. Use a snapshot or installed session for work that must survive. A restart can cost minutes; attached proof should be deliberate and evidence-based.
- **Hot reload is useful but not proof by itself.** Treat an applied delta as a step toward a behavior/log/script/test proof, not as the final freshness claim. `buildStamp` is provenance only; loaded-path identity and a restart are the freshness facts.
- **Terminal isolated outputs do not feed a session's loaded assemblies.** The safe compile lane writes `.artifacts/...`; a dev-lane session runs a byte copy of the package-local interactive build, and the installed lane runs neither.
- **Installed and dev roots are separate.** Do not validate installed behavior against dev host/runtime roots.

## Build modes and output ownership

| Mode                              | Selected by                                    | Output owner                       | Decision                                                                                         |
| --------------------------------- | ---------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| **Isolated**                      | Plain terminal `dotnet build`, `./build`, CI   | `.artifacts/...`                   | Default for safe source/package proof.                                                           |
| **Interactive/package-local**     | An IDE build or explicit non-isolated override | Package-local `bin/obj`            | The byte source a dev-lane session copies from and the emitter baselines against.                |
| **Terminal interactive override** | `/p:PeIsolatedBuild=false`                     | Package-local `bin/obj` from shell | Escape hatch; rewrites the fixed path a live dev-lane session was copied from. Use deliberately. |

Verified mechanics:

- Isolated builds redirect outputs into `.artifacts/build/...`.
- Non-isolated builds keep package-local `obj/$(Configuration)` intermediates.
- Full `pack` publishes Pe.App once into `.artifacts/publish/installer/revit/<year>`.
- Repo guards disable `DeployAddin` and `LaunchRevit` during isolated terminal builds.
- `.Tests` configurations force off `DeployAddin` and `LaunchRevit`.
- Non-release interactive builds pin `AssemblyInformationalVersion` to stable `dev` to reduce hot-reload baseline churn from generated metadata.

## SDK pin and release feed

`pe-revit sdk adopt <version> --plan` shows the adoption steps; `pe-revit sdk adopt <version>` applies them. The verb repins `global.json` and `.config/dotnet-tools.json`, points `nuget.config` at the release feed, restores the tool, regenerates the vendored TypeScript contract, reports removed exports, installs the bootstrap for the manifest's years, and writes a receipt. Review removed exports and cut consumers over before claiming acceptance. The bootstrap install is machine-wide: adopting in one worktree breaks every other checkout still pinned to the old beta (`session.bootstrap-mismatch`, the owner's tray on 2026-10-13). A wave releases to the feed and asks counsel, who lands the pin on main and the tray in one step.

The default feed is `%USERPROFILE%\source\feeds\pe-revit-sdk`, with each release in `<feed>/<version>/`. `product.payloads.json` sets `sdk.feed` to override the feed and `sdk.clientDir` to name the generated client directory. Pe.Tools uses a null feed and `ts/packages/host-contracts/src/vendor/generated`. `eng/sdk-feed` is no longer a package source; its copied nupkgs are gitignored and disposable. Fresh worktrees use the same feed folder.

## Node pin

The root [mise.toml](../mise.toml) `[tools] node` entry is the one Node version, exact `26.14.0`; mise owns Node on every machine. `mise run setup` installs it and `mise run doctor` blocks on any other version. CI reads the same entry through `actions/setup-node` `node-version-file: mise.toml` (v7.1+), and the offload and `main-check` Linux workflows run `mise install` directly. No workflow, `package.json`, or `.node-version` file carries a second Node version.

Installers ship this Node: the `pack` verb builds `pea.exe` and `Pe.Host.exe` as Node SEAs from the `node` first on PATH, and `CreateInstallerModule` refuses to pack when that Node differs from the pin. The real floor is the SEA build: tsdown's `exe` option refuses Node below 25.7.0, and the installer rebuild calls Node's own `--build-sea`. Moving the pin changes what installers ship, so it gets a non-author review.

Known Node 26 hazard: from 26.12.0 (26.8.0 is clean), a CommonJS require cycle loaded under an async `module.register()` load hook aborts the process in V8 (`Check failed: module_status == kLinked ...`). `jiti/register` 2.7.0 installs that hook, so `json-schema-to-typescript` crashes under it; `host-typegen.ts` therefore runs on Node's built-in type stripping. Prefer plain `node` for erasable-only scripts until jiti moves to `module.registerHooks()` (unjs/jiti#481).

## Blank Linux machine

Order that worked on a fresh Ubuntu 24.04 (2026-12-09). The mise pin is read from
`.github/workflows/main-check.yml`, its only home besides `place.yml`.

```bash
sudo apt-get update && sudo apt-get install -y libatomic1 gh xvfb   # libatomic1: mise's Node; xvfb: browser tests on a machine with no display
gh auth login -s read:packages          # read:packages (or write:packages) reaches the private SDK feed
gh auth setup-git
gh repo clone positive-energy-labs/Pe.Tools ~/src/Pe.Tools && cd ~/src/Pe.Tools
git config --global user.name "<name>"; git config --global user.email "<email>"

wf=.github/workflows/main-check.yml
v=$(sed -n 's/^ *version=\(v[0-9.]*\)$/\1/p' $wf); h=$(sed -n 's/^ *hash=\([0-9a-f]\{64\}\)$/\1/p' $wf)
a=mise-$v-linux-x64.tar.xz; d=$(mktemp -d)
curl -fsSL https://github.com/jdx/mise/releases/download/$v/$a -o $d/$a && echo "$h  $d/$a" | sha256sum -c
tar -xJf $d/$a -C $d && install -D -m755 "$(find $d -type f -name mise)" ~/.local/bin/mise
export PATH="$HOME/.local/bin:$PATH"
echo 'eval "$(~/.local/bin/mise activate bash)"' >> ~/.bashrc && eval "$(~/.local/bin/mise activate bash)"

mise trust && mise run setup
# If doctor's Chromium row warns, run the root commands it prints (system libraries, sandbox).
```

`node` and `pnpm` resolve only inside the checkout: mise pins them in its `mise.toml`.

### Always-on agent server

A Linux box that runs T3 and its agents while every laptop and phone is closed. Proven on a Hetzner
dedicated server (2026-12-09): `pnpm verify` green in 17 minutes, and after a reboot with nobody
logged in, T3 came back and was reachable. A turn running during a reboot stops; it does not resume.

Before the block above:
- Hetzner rescue `installimage` is a shell alias; scripts call `/root/.oldroot/nfs/install/installimage -a -c <config>`.
  UEFI machines need `PART /boot/efi esp 256M` in that config.
- Work as a non-root user with sudo, key-only SSH, and `ufw` allowing only OpenSSH. SSH in as that
  user (not `su`): `t3 service install` needs the login's user-service environment.
- `sudo loginctl enable-linger <user>` keeps user services running with nobody logged in.

After `mise run setup`, install the agents first so T3 finds them when it starts: Claude Code from
`https://claude.ai/install.sh`, and Codex as the `codex` binary from its GitHub release, both in
`~/.local/bin`. Then:

```bash
d=$(mktemp -d) && curl -fsSL https://t3.codes/install.sh -o $d/t3.sh && T3CODE_VERSION=<desktop's version> sh $d/t3.sh; rm -rf $d
sudo -v && t3 service install && t3 service protect --yes < /dev/null   # closed stdin stops protect waiting on a prompt
t3 up --connect --headless --yes     # prints a device code: approve it before going on
```

```bash
t3 connect link                      # `up` can report success with the tunnel unlinked
# With no desktop app, nothing turns on Linked environments:
python3 -c 'import json,pathlib; f=pathlib.Path.home()/".t3/userdata/settings.json"; d=json.loads(f.read_text()) if f.exists() else {}; d["linkedEnvironmentsEnabled"]=True; f.write_text(json.dumps(d,indent=2))'
t3 service restart
t3 connect status --json             # want "linked": true and "status": "reachable"
t3 project add ~/src/Pe.Tools
```

Then link the machine from the desktop app and sign in to Claude and Codex through T3.
Antigravity does not run on a T3 server with no desktop app: its sign-in check needs T3's program to run
as a script runner (`-e`), and the standalone `t3` rejects that flag.

## Session launch decision

**No IDE is part of a session's lifecycle.** `pe-revit session` starts, converges, restarts, and stops every Revit this repo drives; there is no Rider plugin, no run/debug configuration in the launch contract, and no bridge to install. The durable model is:

```text
MSBuild solution configuration (Debug.R24 / Debug.R25 / Debug.R26)
=> Pe.Revit.Sdk RevitVersion inference from the Directory.Build.props year list
=> TargetFramework, Revit API refs, and the package-local interactive build output
=> pe-revit session start --project ... byte-copies that output into an immutable generation
```

The active solution configuration is the year authority. What an IDE build still contributes is exactly one thing: it writes the **package-local fixed-path output** (`bin/obj`, not `.artifacts/`) that a dev-lane session copies from and that the hot-reload emitter baselines against. Any build that writes that path — Rider, VS Code, or `dotnet build /p:PeIsolatedBuild=false` — serves equally, and none of them launches Revit.

```powershell
dotnet tool run pe-revit -- start                                                     # open Revit on this checkout
dotnet tool run pe-revit -- hr                                                        # apply your latest edit (hot, else cold swap)
dotnet tool run pe-revit -- session list --json                                        # the session registry
```

`pe-revit guide session` owns the mechanics — resolution, typed states, what `hr` will and will not do. Read it there rather than here. Two things are worth knowing before you type anything: `session hr` tries a hot apply before it ever restarts, and `dotnet build` succeeds while a session runs because Revit loaded the generation copy, not your build tree.

The debugger remains an ordinary attach-to-process against the session's Revit, and it is mutually exclusive with the emitter after the first hot-reload generation.

## Compile decision

Use ordinary `dotnet build` when you need compile confidence.

```powershell
dotnet build .\dotnet\Pe.Revit\Pe.Revit.csproj -c Debug.R25
dotnet build .\dotnet\Pe.App\Pe.App.csproj -c Debug.R25
dotnet build .\dotnet\Pe.Dev.Cli\Pe.Dev.Cli.csproj -c Debug.R25
```

This proves compile correctness only. It does not refresh any session's loaded assemblies, the package-local interactive outputs, installed product roots, or source-linked TypeScript payloads.

## Host suite proof

From `ts`, units and INT use the same full host command:

```powershell
pnpm --filter @pe/host test --run --maxWorkers=2
```

The [host test script](../ts/apps/host/package.json) builds `@pe/kit` before it runs the suite.
Host page-serving and export tests read `packages/kit/dist/pe-kit.js` and its CSS, so source
files alone are not sufficient. The default suite excludes browser fixtures.

Before handing off a landing candidate, run `pnpm exec node scripts/gate.ts --fast` from `ts`.
It checks formatting, syntax lint, Knip and the catalog source hash. The full `pnpm gate`
also runs type-aware lint, package compiler checks, projection checks and repo guards; the
product-removal guard runs only inside `pnpm verify`, which sets `PE_VERIFY=1`.
The full host suite is a separate check.

The Linux `main-check` skips tests gated on `process.platform !== "win32"`. The Windows installer
candidate runs those files whole with `node scripts/windows-tests.ts` (from `ts`; `--list` prints the set).

## Revit proof decisions

### The verb chooses the rung; you choose whether to override it

`pe-revit test --project <P>` is the whole test surface. It reads the project, picks deterministic or fresh, and says which and why. `--attach` is the one override, and it is the only rung a caller decides.

```powershell
dotnet tool run pe-revit -- test --plan --project .\dotnet\Pe.Revit.Tests\Pe.Revit.Tests.csproj --json
dotnet tool run pe-revit -- test --project .\dotnet\Pe.Revit.Tests\Pe.Revit.Tests.csproj --filter "Name~Reports_runtime_assembly_load_paths" --timeout-seconds 900 --json
```

Run `--plan` first when the rung is not obvious: it prints the chosen rung, the reason, the resolved year and configuration, and the exact command, and launches nothing. Real Revit-backed runs should carry a bounded timeout, because a Revit launch or a test-adapter hang is otherwise easy to mistake for agent failure. `pe-revit guide test` owns the refusal table and the fresh-rung machinery.

The durable decision behind the ladder: **the rung comes from the project, never from the machine.** The same csproj takes the same rung on a build agent with no Revit installed as on a developer desktop. Do not build repo-side logic that picks a rung from what happens to be running.

### attached is for a session that already exists

Use `--attach [--id N]` only when a running session's active document, UI state, loaded assemblies, or black-box product behavior is the thing being validated. It converges that session first, so the code under test is the code you just saved.

Do not treat attached proof as “run a build, then trust it.” The attached loop must answer separate questions:

1. Is Host reachable?
2. Is the private Revit bridge connected?
3. Is the required document/session state present?
4. Did the relevant refresh path — a converged delta, or a restart — actually happen?
5. Did a behavior probe, script, host operation, attached test, log delta, or Pea black-box interaction prove the intended behavior?

Prefer the fresh rung whenever hot-reload risk, stale-assembly evidence, member-shape changes, or WPF/BAML/resource changes make an attached answer ambiguous. Several attached runs in a row can leave test and library assemblies loaded until the session restarts.

Attached probes can include host operations, script execution against the running document, attached Revit tests, or black-box Pea review. Script execution is a first-class proof path because it can reference Pe assemblies and exercise Host/Revit behavior in the session. Pea black-box review is also a first-class product harness because it tests the operator-facing product rather than the repo agent’s assumptions.

Do not document or depend on removed public `pe-dev` command groups (`doctor`, `status`, `sync`, `env`, `revit`, or `verify`) for session work. `pe-revit session` owns lifecycle and freshness; the pea MCP tools add Pea status/log context and product-facing probes.

### A durable session, for work one command cannot hold

Use `pe-revit session start` when Revit must outlive a single verb. The checkout-pinned CLI starts that checkout's payload; installed proof uses the actual installed product shim.

```powershell
& "$env:LOCALAPPDATA\Positive Energy\Pe.Tools\shims\pe-revit.exe" --installed session start --year 25 --id pe.app-25-probe --json
dotnet tool run pe-revit -- session start --project .\dotnet\Pe.App\Pe.App.csproj --year 25 --background --json   # this checkout's bytes, an agent's Revit
& "$env:LOCALAPPDATA\Positive Energy\Pe.Tools\shims\pe-revit.exe" --installed session stop --id pe.app-25-probe --unsaved discard --json
```

Omitting `--project` does not grant installed authority. The checkout CLI can infer its own RevitBundle project; it refuses an installed start, including source `--installed`. The actual installed shim with `--installed` starts the installed payload from its fixed product root. Stop and other targeted mutations use the same execution authority as the session they act on. Stop only the session you started, and name its payload lane in the proof.

Every session pe-revit starts is `controlled`. `session list` also reports observed Revit processes and diagnostic rows. A row's presence, custody or bridge readiness does not authorize execution: the SDK's `execution` verdict does. A normally opened installed Revit can be adopted by a targeted mutation when the SDK independently proves its successfully loaded payload belongs to the same installation. Missing, foreign or conflicting loaded owners refuse execution. Pe.Tools relays that verdict and does not infer eligibility from diagnostic rows.

HR applies only to checkout HR sessions. A cold restart discards unsaved edits by default, takes a fresh document checkpoint, and reopens recoverable documents without restoring views. Never-saved documents are dropped. Snapshot and installed sessions refuse HR. Other lifecycle and document actions retain the SDK's unsaved policy and receipt rules.

## Packaging and release decisions

### `./build` is packaging authority, not compile authority

Use `./build` for package and release orchestration. Do not grow it into a replacement for normal `dotnet build`.

```powershell
dotnet run --project .\build\Build.csproj -c Release -- pack
dotnet run --project .\build\Build.csproj -c Release -- pack --configuration Release.R25
```

Pack targets:

```powershell
dotnet run --project .\build\Build.csproj -c Release -- pack desktop --configuration Release.R25
dotnet run --project .\build\Build.csproj -c Release -- pack pea
dotnet run --project .\build\Build.csproj -c Release -- pack installer
dotnet run --project .\build\Build.csproj -c Release -- pack automation
dotnet run --project .\build\Build.csproj -c Release -- pack all
```

`pack` with no explicit target is equivalent to `pack all`. `pack pea` builds only the installed Pea payload package so it can be proved without compiling Revit add-ins or creating an MSI. `pack installer` also creates the Pea payload because the MSI embeds it.

`pack installer` packages the single-server `Pe.Host.exe` (`t3-pe`) together with the bundled
`@pe/host` server plugin (`pe-plugin.mjs`, built via `pnpm --dir ts --filter @pe/host build:plugin`).
T3 loads `pe-plugin.mjs` in-process over the frozen `T3PluginHost` contract: Pe registers explicit
HTTP prefixes and `WS /pe/bridge`, delegates remote authentication to `authenticateRequest` (owner
role required for remote/forwarded traffic; direct loopback callbacks work for local Pe.App/CLI/MCP),
writes the `schemaVersion 3` service receipt on `onListening`, and closes `pe.db`, `cache.db`, the
Revit bridge, and MCP sessions cleanly on `onShutdown` or `requestShutdown`.

There is no separate T3 sidecar executable or staging script (`bin/t3/t3.exe` / `stage-t3.mjs` are
retired). `Pe.Host.Tray.exe` attaches to the single server's service receipt and uses
`POST /admin/shutdown` to request graceful process exit and update handoff.

To run the single server from a checkout, build the plugin and a web app that names this checkout's
host, then start T3 with both loaded:

```bash
pnpm --dir ts --filter @pe/host build:plugin
PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build   # PowerShell: $env:PE_WEB_CHECKOUT_HOST = "1" first
node ts/apps/host/scripts/run-t3-pe.ts --t3-dir <t3code-pe checkout> [--port <n>] [--base-dir <dir>] [--dev <url>]
```

A built web app names the one host it talks to (`dist/client/pe-web-build.json`), and that host
refuses any other name. A plain `@pe/web` build names the installed host; `PE_WEB_CHECKOUT_HOST=1` names the
checkout's. The launcher builds nothing and refuses a web build made for another host.

Package outputs:

- Desktop bundle: `.artifacts/packages/bundles/Pe.App.bundle.zip`
- Pea payload: `.artifacts/packages/pea/Pe.Tools.pea.<version>.zip` plus `.json` manifest
- Design Automation appbundle: `.artifacts/packages/automation/Pe.Dev.RevitAutomation.Worker.<year>.appbundle.zip`
- Portable install package: `.artifacts/packages/installers/Pe.Tools.<version>.install.zip`
- Installer: `.artifacts/packages/installers/*.msi`

**Testing the installer:** Windows Sandbox, runbook at `%USERPROFILE%\WindowsSandbox\InstallerTests\README.md`. SDK `--msi-authoring` only proves the MSI builds and passes ICE.

Repo-owned Sandbox preparation is `tools/release-sandbox/Prepare.ps1 -Spec <json> -RunDirectory <new-directory>`.
It stages explicit hashed files and creates `acceptance.wsb`; it never launches Sandbox or executes an installer.
Preparation always adds the Microsoft VC++ x64 14.51.36247 installer from `%USERPROFILE%\WindowsSandbox\InstallerTests\Input\VcRuntime\vc_redist.x64.exe`.
`VcRuntime.ps1` pins its SHA-256, and preparation refuses a missing or changed cache before staging. There is no VC++ flag or caller-supplied spec row.
Every guest installs that pinned runtime before the previous MSI; this is Sandbox setup, not a product MSI prerequisite.
The spec contains `previousVersion`, `candidateVersion`, and `files` rows with `role`, `name`, `path`, and `sha256`.
Require `previousMsi`, `candidateMsi`, `previousReceipt`, and `candidateReceipt` roles.
Each original SDK installer receipt binds `releaseVersion`, `productKind: Msi`, `sourceRevision` (full SHA), and `sha256` of the final MSI.
The input mapping is read-only. The evidence mapping is the only writable host mapping.
Run `powershell -NoProfile -ExecutionPolicy Bypass -File tools/release-sandbox/Check.ps1` for preparation checks.
The guest installs the real previous MSI into its OS-known install root. It requires the previous installed updater's
published GitHub feed to offer the exact expected candidate version, SHA256 and length before admitting an update.
It then uses the previous host's `POST /host/update` consent path, reads the SDK terminal receipt, and checks the responsive
successor against the installed claim's PID, process start, path, version and tray child. Direct MSI installation proves only admission.
The historical beta.192 bootstrap recovery used `recoveryZip`, a hashed external SDK CLI ZIP with `Pe.Revit.Cli.exe` at its root, when the previous host was unavailable. That result proves recovery only and cannot pass the normal host self-update gate. SDK beta.193 requires actual installed product authority for `update apply`; an external ZIP or checkout CLI cannot acquire it through flags or a manifest path. The recovery option is not a supported beta.193 apply path. An optional `dotnetRuntime` file installs that guest prerequisite; VC++ installation is unconditional.
The calibrated native console observer retains create/show events and refuses dropped events or visible product consoles.
Tray child presence does not prove the tray icon or app-window interaction; those remain separate UI proof.
An unpublished candidate cannot pass the GitHub-only predecessor check. Publishing and Sandbox launch are separate authorized steps.
No Revit or Autodesk login is permitted in this Sandbox lane.

`CreateBundleModule` owns the Pe.App year staging used by both transports.
`CreateInstallerModule` owns the host/Pea SEA payload builds plus the product release-signing
boundary. The MSI also lays Desktop and Start Menu shortcuts to `Pe.Host.exe --show-tray` (named "Pe.Tools Tray") from the host
payload's `shortcut` block in `product.payloads.json` (SDK beta.178 `pe-revit msi`); a bare launch of
the SEA with no `PE_LANE` is the installed lane and claims the ordinary `host` service, so a Revit
started afterwards joins it. SDK `pe-revit install package`
copies the manifest-declared sources into the portable zip and writes its release receipt;
`pe-revit msi` consumes the same checked manifest and emits the MSI. Pe.Tools then signs that final
MSI and refreshes only the receipt's MSI SHA-256 so the receipt describes the bytes that will be
published. Pe.Tools does not rewrite a transport manifest or build zip topology.

The SDK bundle target publishes the Revit year matrix once into the installer manifest's source
root; the desktop bundle and installer transports consume those same bytes. The SDK builds the
independent year configurations in parallel. Installer packaging likewise builds Host and Pea
concurrently, then composes the install zip and MSI concurrently from their immutable payload
sources. The temporary SEA input bundles are removed after executable signing because they are
build inputs, not installed runtime files.

On Windows, installer packaging rebuilds each Vite+ bundle with Node's direct SEA builder using a
temporary Node copy whose existing Authenticode signature has been removed. It then signs and
verifies the final host and Pea executables. Injecting into the signed Node executable produces a
malformed signature table and makes SignTool fail with `0x800700C1`.

After that rebuild and before signing, `CreateInstallerModule.MakeGuiSubsystem` flips the host
executable's PE subsystem from console to windowed: Node's apphost is a console image, and a host
started from the login Run value or the Start Menu shortcut would otherwise own a console window
whose close kills the host and its tray. Node black-holes stdout without a console; the installed
lane tees its console to `logs/host.log.txt` under the product root and keeps three numbered segments beside it. Each segment is capped at 5 MiB.

Installer packaging rejects `--configuration` and requires a publish root for every desktop Revit
year declared in `product.payloads.json`. Those years must come from the repo matrix in
`Directory.Build.props`. The SDK clears the shared Revit staging root once before parallel year
builds so stale payloads cannot survive while concurrent outputs remain isolated by year. Other pack
targets may still use `--configuration` for a narrow artifact.

`CreateAutomationBundleModule` likewise supplies only Pe.Tools policy: the worker project, eligible
year matrix, output root, and product version. SDK `PeCreateAppBundle` builds each engine lane and
owns the `.bundle`/`Contents` layout, `DBApplication` `.addin`, `PackageContents.xml`, zip, and hashed
receipt. Keep APS authentication/submission in the interim `Pe.Dev.Cli` adapter; do not
move Pe.Tools workflow semantics into the SDK or restore product-owned appbundle composition.

### Publish is a GitHub release workflow

The build pipeline has a `publish` command, but its module publishes release assets through GitHub and is skipped without a GitHub token. Treat it as CI/release-lane behavior, not a normal local validation command. Publish requires a production certificate through `PeCodeSignThumbprint` or `PeCodeSignPfx`; PFX use also requires `PE_CODESIGN_PFX_PASSWORD`. RFC 3161 timestamping is mandatory (`PeSignTimestamp=false` is rejected); `PeSignTimestampUrl` may override the default timestamp service.

Without an explicitly configured signing identity, local `pack` initializes the SDK development
certificate and signs its PE/MSI outputs without a timestamp. Those artifacts are acceptance-only:
they validate the complete signing and packaging mechanics on a developer machine that trusts the
certificate, but must not be distributed. `pack publish` rebuilds with the explicitly configured,
timestamped production identity and verifies the release artifacts before upload.

The SDK-owned `pe-revit release --build` path invokes this repo's existing `pack` command through
the manifest's `release.build` entry. SDK distribution mode bypasses the local development
certificate and verifies that reconstructed PE payloads are unsigned when no production identity
is configured. With `PeCodeSignThumbprint` or `PeCodeSignPfx`, the same path signs and verifies the
payloads with mandatory timestamping. The SDK also refuses any staged binary carrying its
development certificate, so the invalid local-certificate state cannot ship.

```powershell
dotnet run --project .\build\Build.csproj -c Release -- pack publish
```

## Runtime and install layout decisions

`product.payloads.json` at the repo root is the single authority for the installed layout: payload names, entry executables, `bin/`/`shims/` shape, the host service's port and health/shutdown routes, and the release version. The SDK's `InstalledProduct` reads it, the MSI copies it to the install root, and the installed host reads its own version back out of it (`host-lifecycle.ts resolveHostVersion`). Build and installer code reads that manifest directly rather than restating any of it.

`Pe.Shared.Product` owns only what the product itself owns: identity (vendor/product/user-visible name) and the local paths for product-owned state, logs, caches, and user-authored documents. It holds no binary paths and no build projection.

### Shared service primitive and explicit lifecycle

The SDK service-file contract (`ServiceFile` and the shipped TypeScript client) owns one named out-of-process service incarnation per product root: atomic service-file identity, actual bound port, and version/lane matching. Pe.Tools reads and writes that file for `Pe.Host` instead of inventing a second identity format; the start-if-not-healthy loop itself lives in `TsHostLauncher` (C#) and `host-ownership.ts` (TS).

That boundary is deliberately narrower than Revit orchestration:

- One product root plus service name means one active host. Dev takeover can retire only a verified dev incarnation from the same checkout. Installed replacement can retire only a verified incumbent from the canonical installation. Neither path evicts an unknown process or crosses payload lanes.
- `Pe.App` is a client of the healthy shared host, not a lane supervisor. Loading or reconnecting a Revit add-in is not permission to replace the host.
- Host discovery does not choose a Revit process. Raw `/call`, web, Pea, scripting, capture, and operation surfaces must preserve an explicit bridge-session selector; ambiguity is a hard failure.
- Script execution performs the requested targeted call only. It must not build, converge, or restart the dev session. Agents inspect freshness and invoke SDK lifecycle actions explicitly.
- A clean checkout may launch its checkout-pinned source host without a staged `Pe.Host.exe`, but that launch path is not a build or Revit-convergence path.

A checkout's native acceptance round runs through `tools/acceptance.py` (setup a copied home and own host, a controlled session on model copies, `sdk` envelopes, census with the owner-root diff, teardown of only what it recorded). The acceptance bar is the field drive in `Pe.Revit.Sdk/RUNTIME_ACCEPTANCE.md` — one operator, released artifacts, a real Revit, cold start through stop. There is no second rig. Per-run records are disposable (the surviving pin decision is in `docs/features/host/LEDGER.md`).

Strict execution belongs to one runtime owner. Source host, Pea/MCP and Revit use the actual checkout containing their modules or SDK payload descriptor. `PE_TOOLS_SOURCE_ROOT` must agree with that checkout. Installed host and Pea require a Node SEA at the exact manifest-declared executable under the canonical product root; a copied executable cannot claim installation ownership. Bridge registration and SDK resolution must match lane, checkout or installation root, service name and process incarnation before dispatch. An explicit id, pid, URL or path cannot waive these checks. Read-only diagnostics can show every runtime without selecting one for execution.

SDK invocation must also preserve that owner. Checkout execution uses `dotnet tool run pe-revit --` with the owning checkout as its working directory. Installed execution uses that installation's SDK entrypoint and manifest. Ambient command overrides, global-tool fallback and another checkout's launcher are not execution authority. The checkout pins beta.193 and copies its canonical clients; compilation and deterministic consumer checks do not substitute for native or installed acceptance.

Installed startup first tests the fixed loopback port with an exclusive bind/free probe. An occupied port uses native `netstat -ano -p tcp` and `Get-Process`, together with the SDK service receipt, incarnation, canonical executable and health proof. CIM availability is not a startup requirement. Failed owner discovery refuses reuse or eviction; it never authorizes another installed port.

### Runtime topology: readiness is not routing

```mermaid
flowchart LR
  Web["Browser"] --> Vite["Worktree Vite frontend<br/>HMR and documents"]
  Vite -->|API proxy to claimed endpoint| SourceHost["Worktree Pe.Host<br/>Effect API and Revit bridge"]
  Pea["Pea / MCP / raw caller"] -->|service-file baseUrl + selector| SourceHost
  SourceHost -->|bridgeSessionId| DevSession["dev-lane session (converged, hot reload)"]
  InstalledWeb["Installed browser / Pea"] --> InstalledHost["Installed Pe.Host<br/>manifest-declared port"]
  InstalledHost -->|bridgeSessionId, same installation| RoutedInstalled["installed-lane session"]
  SDK["pe-revit session<br/>private SDK bridge /status"] --> Controlled["SDK-ready controlled Revit"]
  Test["pe-revit test (fresh rung)"] --> FreshRevit["ephemeral controlled Revit"]
  Controlled -. "verified owner selects its own host" .-> DevSession
  Controlled -. "verified owner selects its own host" .-> RoutedInstalled
```

A running web app plus an SDK-ready session are not connected unless Pe.Tools registers a
host/session route between them. The SDK proves the session's process, generation, descriptor, and
private readiness endpoint; it narrates `Pe.Host` as a companion leg but never starts it. Product
callers therefore carry two independent coordinates:

- `baseUrl` locates the Pe.Host incarnation for one installed lane or source worktree using the SDK service primitive's actual bound port.
- `bridgeSessionId` selects one Revit process inside that host and travels in `x-pe-bridge-session-id`.

Never infer one coordinate from the other. Typegen, Pea, browser operations, raw calls, settings,
capture, and scripting must preserve both; a requested/returned selector mismatch is a hard failure.

The page retains its owner in `import.meta.env.PE_RUNTIME_SERVICE`. `hostFetch` sends `x-pe-runtime-service`; EventSource uses `peRuntimeService`. Vite refuses a foreign page owner before proxying and binds accepted requests to its own checkout service. Host `readRequestIdentity` checks HTTP and WebSocket ownership before routing and refuses browser API requests with missing owner metadata. Port reuse cannot relabel an already loaded page. Machine's `runtimeMatch` and the version chip report owner match, refusal, disconnection or unknown evidence; a verified owner match does not prove fresh payload bytes.

Key local roots:

```text
%LocalAppData%\Positive Energy\Pe.Tools\bin\host\      # installed shared Pe.Host runtime
%LocalAppData%\Positive Energy\Pe.Tools\bin\pea\       # PATH-visible pea launcher/payloads
%LocalAppData%\Positive Energy\Pe.Tools\dev\bin\host\  # dev-lane host runtime, not MSI-owned
```

Do not validate installed behavior against the dev host root. MSI upgrades intentionally replace the installed host runtime tree under `bin\host`; installer cleanup must never target `dev\bin\host`.

Installed Pea ships at a fixed path; the installer lays it and MSI replaces it in place. There is no version pointer and no `versions\` tree:

```text
%LOCALAPPDATA%\Positive Energy\Pe.Tools\
  shims\pea.exe                       # the PATH-visible launcher (dev when pea.dev.txt present)
  bin\pea\
    pea.exe                           # the Node SEA (entry)
    bundle\                           # the SEA bundle sources
```

The payload is a Node SEA executable produced by Vite+/tsdown from `ts/apps/pea/src/main.ts`. Host and Pea application code remain bundled into their SEAs. The two locked ACP adapters (`@agentclientprotocol/claude-agent-acp`, `codex-acp`) are bundled into the Host SEA, which runs one as its own child through `Pe.Host.exe --adapter claude|codex` (`ts/apps/host/src/index.ts`); no second Node ships. The adapters drive the user's own CLI: `adapterCli` resolves the official installer path (`%USERPROFILE%\.local\bin\claude.exe`, `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`), else the first `<cli>.exe` on PATH, and passes it as `CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH`; with none found the installed host refuses the harness as not installed, and readiness offers the vendor's one-line installer. The Pea MCP uses the sibling installed Pea SEA. PROVEN[artifact, packed `Pe.Host.exe` 2026-10-08: both adapters answer ACP initialize and session/new driving the user's claude.exe and codex.exe]. Build machines need Vite+ with Node 25.7.0+ and the `ts` dependency store; end-user machines run no package installation and need no global Node or npm; a subscription harness needs its vendor CLI installed and signed in by the user. The shim resolves the installed target by fixed path; `pea --installed` forces it; a `pea.dev.txt` (written by `pe-revit dev link`) routes to the checkout instead.

Private `ts` packages are source-exported for development. Their Vite+ package configs use explicit `pack.entry` values so `vp pack` can still produce artifacts without mutating package exports back to `dist`; keep installed payload bundling as the artifact boundary instead of adding parallel `main` / `main-installed` source entrypoints.

Artifact proof for `pack pea` touches no Revit. It proves archive shape and portable light CLI behavior, such as `--help` and host-operation contract search from a temp root. It does not prove attached-rung behavior, fresh-rung behavior, installed MSI registration, or full TUI rendering freshness.

### PATH-visible CLI decision

`pea` is the product/operator CLI. In the source-linked dev lane it is a PATH-visible launcher command under the installed-shaped `bin\pea` root, but it executes TypeScript sources from `ts/apps` instead of an installer payload. (There is no separate `peco` dev CLI anymore; SDK `pe-revit` owns dev-session mechanics.)

The clean source-linked CLI model is:

- Bare `pea` launches the Pea Revit/operator agent TUI from `ts/apps/pea/src/main.ts`.
- The source-linked `pea` package script uses `vp exec jiti src/main.ts`. This runs on the mise-pinned Node while letting `jiti` handle the repo's TypeScript/NodeNext source graph. Raw `vp exec node src/main.ts` is not enough for this source graph because Node's built-in TypeScript support is still strip/transform limited and does not resolve the repo's `.js` source specifiers back to `.ts`.
- `vp run dev` from `ts` starts the checkout's host and its separately owned Vite frontend.
- `pea <subcommand> ...` stays available for product/operator commands such as `host` and `script`.
- `pea --prompt "..." [--thread <id>] [--json]` runs one headless Pea turn and prints `{ threadId, response }` — the black-box product probe lane.
- `pea --installed ...` is the explicit installed-lane selector. Use it in installed-lane validation and scripts where ambiguity would be expensive.
- `pea --dev ...` is the explicit source-linked selector: it routes through the shim's `pea.dev.txt` marker (written by `pe-revit dev link`) and runs the Pea app from `ts/apps/pea`.
- `PEA_RUNTIME=dev` is a local shell convenience only. Do not use ambient environment selection as proof of lane.
- `Pe.App` captures startup ownership through `PePayloadContext`: a verified `SourceRoot` selects that checkout; installed payload provenance selects `InstallRoot` and its fixed host layout (`bin\host\Pe.Host.exe`). Missing checkout metadata is not permission to guess an installed owner. Environment overrides cannot change that startup identity.

This source-linked shape is intentionally about developer iteration, not installer payload ownership. A shim's `{name}.dev.txt` marker is a per-shim capability registration written by `pe-revit dev link`. It does not prove packaged installed behavior and should not be used as installed-lane evidence.

`pea` is the product/operator surface; SDK `pe-revit` owns source linking and Revit proof; ordinary
package scripts own TypeScript development. `Pe.Dev.Cli` remains an interim adapter over
Pe.Tools-specific APS workflows. It is not a web or host supervisor.

### Source-linked web dev

Source-linked web dev is one command, one checkout, and one browser origin. The backend and frontend run in separate Node processes.

- `vp run dev` from `ts` or `apps/host` runs the watched host. After the SDK grants its service claim, it starts Vite from the same checkout and passes the claimed backend address over IPC. The launcher prints the checkout, browser URL, and backend URL.
- On Windows, stopping `vp run dev` also stops Revit launched through that Host. Ordinary Host source reloads preserve Revit.
- Vite owns document serving, its dependency optimizer, and HMR. Product APIs, SSE, and the Revit bridge proxy to the exact claimed backend. `/ops` document navigation stays in Vite; JSON catalog requests reach the host.
- Each checkout retains `host-source-<hash-of-canonical-source-root>.json`. Revit, Pea, and MCPs discover that backend receipt exactly as before. Installed `host.json` remains separate. Browser navigation to the dev backend redirects to its frontend and preserves the path and query.
- `dev` authorizes same-checkout takeover. `attach` starts the same pair without takeover or a source watcher, for supervisors. `dev:no-revit` retains its separate service identity and disables native capabilities. No command changes SDK session custody.
- React edits and Vite configuration reloads leave the backend process intact. Host source and shared workspace-package source edits restart the pair. Each listener remembers its own port preference; neither chooses another checkout as a fallback.
- Host scope shutdown closes its frontend child. An unexpected frontend exit fails the host rather than leaving a half-running pair. The child also closes on IPC disconnect, including an abrupt backend exit.
- `scripts/dev-watch.ts` watches Host `src` and the transitive workspace package runtime dependencies declared in its manifest, not every package. Vite owns frontend HMR: kit-only edits must not tear down the host and frontend. Kit page assets are read on request, not imported host code. Dependency roots are resolved when the watcher starts; restart the dev command after changing package dependencies. The prior all-package policy made concurrent kit edits repeatedly restart the Chadds browser proof (2026-10-26; source and file/process timestamps); the narrower roots are deterministic-tested, with live restart isolation requiring a freshly launched watcher. A notification still counts only when the file's mtime postdates the watch: with NTFS last-access updates on (Windows 11 default, `fsutil behavior query DisableLastAccess`), Windows reports every read as a change, and jiti and Vite loading the sources restarted the pair in a loop (proved 2026-10-01: 5 restarts in 2 minutes before the filter, 0 after, one named restart per real write). Authorized Host shutdown retires the watcher before cleanup, then returns the command to the shell; later edits cannot resurrect the retired terminal. Node's built-in watch mode is unsuitable because it waits for edits after its child exits.
- `vp run dev --share` also publishes the frontend to the tailnet with `tailscale serve --bg <vite port>`; the host stays loopback-only because Vite proxies every host route. The Tailscale CLI prints an enable link and waits when Serve is off for the tailnet, so it runs as a child of the frontend and that one rule (https 443) is turned off when the frontend exits, leaving other repos' shares alone.
- Node runs `scripts/dev-watch.ts` and `scripts/dev-web.ts` with native type stripping. The Host source graph still runs through `jiti` because it contains TypeScript syntax that requires transformation; do not install that loader in the Vite child, where its default-only ESM wrapper hides named exports from Vite's config bundle.
- Optimizer caches belong to individual frontend launches. This prevents concurrent or retiring launchers from deleting each other's bundles, at the cost of cold optimization after a backend restart. Normal frontend HMR and configuration reloads reuse the launch's cache.

On a user computer, `TsHostLauncher.EnsureInstalled` asks the SDK to start or share the manifest's `Pe.Host.exe`. That executable bundles the runtime and serves `web/client` beside itself, including APIs and the Revit bridge on one backend port. No checkout, Vite server, source watcher, or package installation is needed. The Revit bridge supervisor can reconnect or ensure a replacement Host after a disconnect; that is product recovery, not a dev watcher resurrecting. The source dev entrypoint is not installed-lane proof.

Useful dev-lane refresh commands:

```powershell
pe-revit path ensure     # once per machine: registers <appBase>\shims on the user PATH (safely)
pe-revit dev link        # from this checkout: routes the pea shim to source and the pe-revit shim to the cwd's pinned tool
pe-revit dev status      # shows each shim's resolved lane
pnpm --dir ts dev
pea
pea --installed --help
```

PATH and dev-shim management is SDK-owned (`pe-revit path`, `pe-revit dev`). The deleted
`pe-dev bootstrap-path` and `pe-dev pea link-dev` commands hand-edited the user
PATH (REG_SZ overwrite, whole-PATH rewrites) and maintained a second launcher generator in `bin\pea`.
One PATH entry — the product shims dir — is the condoned way onto PATH; everything else is a shim
file in that dir. A shim runs dev when ITS `{name}.dev.txt` exists (written by `dev link`), installed
otherwise; `--installed` / `PE_LANE=installed` forces the installed target.

Worktree identity comes from the actual module checkout (`.git` + `Pe.Tools.slnx`); caller location
and spawn plumbing must agree. The SDK shim selects the current checkout's pinned launcher rather
than relabeling another checkout's sources. `PE_LANE` and `PE_TOOLS_SOURCE_ROOT` are checked spawn
plumbing, never a cross-runtime override. `--host` and `PE_TOOLS_HOST_BASE_URL` may select an exact
URL or service only when discovery proves it belongs to this runtime owner. Other checkouts,
opposite lanes and unverified hosts refuse. `pe-revit service list` and `pe-revit session list`
are diagnostic inventories; the latter includes controlled, observed and ineligible rows.

If you used the old flow on this machine, clean up once: delete `%LOCALAPPDATA%\Positive Energy\Pe.Tools\bin\pea\*.cmd`
and remove the `bin\pea` / Pe.Dev.Cli output-dir entries from your user PATH (the SDK never writes those).

Do not use a dev command to rewrite the installed-shaped `pea` payload selection: source-linked dev
work is `pe-revit dev link` + `pea`; packaged installed payload validation is the
installer/package lane or `pea --installed ...`.

## Contract decisions (runtime op catalog)

C# operation metadata owns the contract. `GET /ops` serves the selected bridge catalog, including request/response JSON Schemas. If bridge acquisition fails, it serves the generated `hostOpCatalog` and reports availability separately in `bridgeCatalogError`; it does not claim a selected `bridgeSessionId`. Host-local operations take precedence in both cases. Typegen runs two lanes (`7af1eba`):

```powershell
# Offline projection, from ts/ (the gate and `mise run setup` run the no-op-when-current build)
pnpm codegen
# live lane: session-targeted parity check against a running host
pnpm --filter @pe/host-contracts codegen:verify-live -- --host <loopbackOrigin> --session <bridgeSessionId> --context-file <service.context>
```

The live check compares the selected Revit session's `nativeBoundKeys` with the generated catalog.
Use the operator `.context` file beside the running Host's service receipt. The verifier reads
the credential from the file and sends it only to a loopback address.

The offline exporter, `dotnet/Pe.Dev.Catalog`, runs on the .NET runtime. The codegen scripts build `Pe.App` for Revit 2025 and supply the compiled add-in and its resolved references, including the Windows Desktop reference assemblies, as metadata inputs. Request, response and artifact schemas use portable DTOs and shared field-option descriptors. Embedded schema text uses LF on both systems.

The projections are build output in ignored `packages/host-contracts/generated/`, never checked in. `packages/host-contracts/scripts/ops-catalog-hash.ts` builds them: it digests every non-test C# source and re-runs the dotnet exporter only when that digest moves, then runs the generator `packages/host-contracts/scripts/host-typegen.ts` when the exported catalog or a generator input moves (a warm no-op takes well under a second). `mise run setup`, the first step of `pnpm gate`, `place.py setup` (offload runners and the `main-check` Linux job) and the `build` script of every package that resolves the projections run it, so a fresh checkout, a C# op edit and a bare package build all reach the TypeScript current. Runs do not serialize, so start parallel cold builds after one run. The exporter needs the pinned SDK in the NuGet cache and the .NET 8 runtime; CI jobs that build TypeScript restore `Pe.Dev.Catalog` for `Debug.R25`. The one checked-in derivative is `agent-contracts/src/generated/command-axes.generated.ts`: `semantic-actions.ts` validates every command row at load and the generator loads it, so the table cannot be rebuilt from nothing; the gate's command table step (`scripts/refresh-command-table.ts --check`) fails on its drift and `pnpm codegen` rewrites it. Schema required-ness is honest per direction: response properties are required exactly when non-nullable in C#; request properties are required only when non-nullable _and_ their constructor parameter has no default (`BridgeOpSchemaGenerator`).

What lives in `@pe/host-contracts`:

- `generated/host-ops.generated.ts` (build output) — browser-safe operation interfaces, the `HostOps` map, `hostOpKeys`, and `hostOpSafety`.
- `generated/host-catalog.generated.ts` (build output) — the complete host-only C# metadata projection `hostOpCatalog`, exported as `@pe/host-contracts/catalog`.
- `src/operation-types.ts` — hand-authored TS-only op schemas (settings runtime, APS auth, logs), key guards, `OpKey`/`OpRequestOf`/`OpResponseOf`.
- `src/contracts/` — hand-authored bridge protocol, product constants, and operation vocabulary.

Session selection is caller scope, not operation payload: `HostSessionScope.bridgeSessionId` travels as the `x-pe-bridge-session-id` header on `POST /call` and `GET /ops`. The catalog response echoes `bridgeSessionId`; the live verify lane refuses a mismatched echo or a `bridgeCatalogError`, so static discovery cannot pass as live parity. The offline lane involves no session at all — and today it silently swallows a `--session` arg (host ledger, drive B-10).

### Field options, examples, and the registration gate

Operation metadata travels with the thing it describes, and the connected session validates it at registration — callers never hand-maintain a parallel copy.

- **Field options and descriptions live on the request DTO.** `[FieldOptions("<domain>")]` on a property (`dotnet/Pe.Shared.RevitData/FieldOptionsAttribute.cs`) makes `BridgeOpSchemaGenerator` emit an `x-options` node on that property's request schema, and the property's XML `<summary>` becomes its schema `description`. The `/ops` form renders an option-backed string field as an input + `<datalist>` and shows the description; agents read the same off the catalog. This requires `GenerateDocumentationFile` on the _defining_ project and the `.xml` present beside the assembly at runtime (it deploys with the bundle, so a missing description usually means the dependency's outputs went stale — see the SDK stamp/deploy note above — not that XML was skipped).
- **Options resolve live, by key.** The `field-options` Reading (`{ target, key, context }`) is the one door; the host serves it from the `revit.catalog.field-options` op (`{ key, context }` → `{ descriptor, items, result }`), which resolves against the shared `SettingsValueDomainRegistry`, so category/family/parameter lists come from the open document. A key resolves alone (no property binding), so it must be globally unambiguous. HostOnly keys are baked into `settings.schema` and never read; a LiveDocument key's Reading carries the document change mark.
- **Registration is the validation gate.** `OpRegistry` scans in two phases — discover + validate the whole set, then commit — so a failed op cannot half-register and mask the real error when the bridge supervisor re-scans on every reconnect. Validation strict-deserializes every request example and safe default against the request type (`MissingMemberHandling.Error`), so example drift fails registration and the unit tests instead of reaching a caller. Examples and call guidance are capped at two entries each.

## Design Automation decision

Design Automation flows touch no Revit session. Keep first-pass audit manifests intentionally small: one or two models before broadening.

```powershell
dotnet run --project dotnet/Pe.Dev.Cli -- automation auth login
dotnet run --project dotnet/Pe.Dev.Cli -- automation browse hubs
dotnet run --project dotnet/Pe.Dev.Cli -- automation manifest create --path docs/context/my-run/schedules.json
dotnet run --project dotnet/Pe.Dev.Cli -- automation submit schedules --manifest docs/context/my-run/schedules.json
dotnet run --project dotnet/Pe.Dev.Cli -- automation inspect receipt --receipt latest --download-artifacts true
```

The automation shell is `Pe.Dev.RevitAutomation.Worker`, not desktop `Pe.App`. Desktop and DA remain
sibling shells over shared DA-safe runtime packages. `Pe.Dev.Cli` (`dotnet run --project dotnet/Pe.Dev.Cli -- automation`, no shim) is an interim thin terminal
adapter; a future Pea/host workflow can replace it when product use proves the right operation shape.

## Build matrix and configuration facts

- Default Revit year: `2025`.
- Default no-config solution configuration: `Debug.R25`.
- Solution configurations span `Debug`/`Release` for R23-R26, plus matching `.Tests` variants.
- Revit 2023/2024 packages target `net48`.
- Revit 2025/2026 and out-of-proc tooling target `net8.0-windows`.
- `Pe.Shared.*` packages are `netstandard2.0` shared-neutral libraries.
- Build packaging projects are explicit build-infrastructure tools.
- `Pe.Revit.Tests` is the only package whose projects can take the fresh or attached rung; everything else is deterministic.

## Build/package authorities

- `Pe.Tools.slnx` is IDE organization and parity input, not the build-matrix source of truth.
- `Directory.Build.props` owns the repo Revit-year list, default year, short solution configurations, isolated defaults, and product knobs.
- `Pe.Revit.Sdk` owns project taxonomy, target-framework projection, Revit package policy, deploy, and guardrails.
- `Pe.Revit.Versioning` owns non-MSBuild Revit suffixes and Design Automation support facts.
- `build/BuildArtifactLayout.cs` owns `.artifacts/...` package topology.
- `build/ProductLayoutAuthority.cs` composes repo/build/install layout and SDK installer payload paths.
- `pe-revit install package` and `pe-revit msi` own transport composition from the checked
  `product.payloads.json`; `CreateInstallerModule` only produces its declared source directories.

## Compact command index

| Goal                              | Use                                                                                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Safe compile                      | `dotnet build .\dotnet\<Package>\<Package>.csproj -c Debug.R25`                                                                                                                                              |
| Recover poisoned dotnet sandbox   | `.\tools\dotnet-sandbox-safe.ps1 <dotnet args>`                                                                                                                                                              |
| Revit-backed test proof           | `dotnet tool run pe-revit -- test --project <P> --filter "Name~..." --timeout-seconds 900 --json`                                                                                                            |
| Which rung, and why               | `dotnet tool run pe-revit -- test --plan --project <P> --json`                                                                                                                                               |
| Attached proof                    | `dotnet tool run pe-revit -- test --project <P> --attach [--id <name>]`; add the pea doors (`pe_find`, `pe_read`, `pea --prompt`) when Pea's view of the fleet or product probes should accompany the proof. |
| Apply your latest edit            | `dotnet tool run pe-revit -- session hr --id <name>`                                                                                                                                                         |
| What Revit is running             | `dotnet tool run pe-revit -- session list --json`                                                                                                                                                            |
| Durable installed-lane session    | `& "$env:LOCALAPPDATA\Positive Energy\Pe.Tools\shims\pe-revit.exe" --installed session start --year 25 --json`                                                                                               |
| Product host/log/script check     | `pea host ...`, `pea script ...`                                                                                                                                                                             |
| Package artifacts/MSI             | `dotnet run --project .\build\Build.csproj -c Release -- pack`                                                                                                                                               |
| Package one year                  | `dotnet run --project .\build\Build.csproj -c Release -- pack --configuration Release.R25`                                                                                                                   |
| Package desktop bundle only       | `dotnet run --project .\build\Build.csproj -c Release -- pack desktop --configuration Release.R25`                                                                                                           |
| Package Pea payload only          | `dotnet run --project .\build\Build.csproj -c Release -- pack pea`                                                                                                                                           |
| Package installer only            | `dotnet run --project .\build\Build.csproj -c Release -- pack installer`                                                                                                                                     |
| Package automation appbundle only | `dotnet run --project .\build\Build.csproj -c Release -- pack automation`                                                                                                                                    |
| Publish GitHub release artifacts  | `dotnet run --project .\build\Build.csproj -c Release -- pack publish`                                                                                                                                       |
| Link source CLI shims             | `pe-revit path ensure` (once), `pe-revit dev link`, then `pea`                                                                                                                                               |
| Run source web dev explicitly     | `pnpm --dir ts dev`                                                                                                                                                                                          |
| Validate installed `pea` lane     | `pea --installed ...`                                                                                                                                                                                        |
| Regenerate host op types          | `pnpm --filter @pe/host-contracts codegen` (offline); `codegen:verify-live -- --session <id>` for live parity                                                                                                |
