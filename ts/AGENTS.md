<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Use `pnpm verify` at substantial checkpoints: before a worktree merge or release, after accumulated messy changes, or after a few major waves. Iteration and checkpoint commits use claim-specific checks under `execute` and `prove`; CI still runs the comprehensive command.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `mise run doctor` from the repo root and include its output when asking for help. mise, not Vite+, owns Node here.

<!--VITE PLUS END-->

# Pe.Tools TypeScript Workspace Decision

## Decision

`ts` is the TypeScript workspace for Pe.Tools product-adjacent surfaces: user-facing `pea`, generated Host contracts, and small TypeScript libraries that make agent/TUI work possible.

This workspace should use:

- pnpm workspaces for package linking and dependency ownership.
- Vite+ / `vp` for TypeScript app/package tasks, root lint/fmt/test policy, task graph execution, and bundle/package outputs.
- source exports for private internal workspace packages by default.
- dist outputs only at artifact boundaries: installed CLIs, frontend bundles, packaged runtime payloads, and any package that later becomes independently publishable.
- generated packages as generated projections from C# authority, with app-local callers or generated RPC surfaces shielding app code from generated churn.

The default internal package shape is:

```json
{
  "private": true,
  "type": "module",
  "exports": {
    ".": {
      "types": "./src/index.ts",
      "import": "./src/index.ts"
    }
  }
}
```

This is a private-product monorepo posture, not a public npm package ecosystem posture.

Names may change, but the authority boundaries should not blur.

`pea` is the user product entrypoint. It is a thin CLI over the host: T3 owns Pea conversations, execution, and inference under ADR 0040. It is not the semantic authority for Revit behavior, settings semantics, JSON schema generation, product layout, or Host operation contracts.

There is no separate dev agent surface anymore (`peco` was deleted): the SDK `pe-revit` CLI/MCP owns execution-loop and test mechanics, and the `pea` MCP server owns product tools.

`@pe/runtime` is the thin shared runtime helper package below Pea and tooling. Keep it limited to route-workspace state, resource streams, invocation scope, runtime-owner resolution, and analytics that need Pe-owned policy. T3 owns the agent loop, models, provider settings, and conversation state. The host projects Pe-owned session views from `apps/host/src/engine/`.

Before a product under `ts/products/` stores a new fact, walk the home ladder in [ADR 0058](../docs/adr/0058-the-home-ladder.md) and stop at the first rung that holds.

Package direction is `contracts <- runtime <- mcps/host/web`. Contracts and runtime must not import MCP or app adapters through package names or relative paths. Contracts must not depend on runtime. `@pe/runtime/context` owns invocation scope, caller-context transport, and its browser projection. `@pe/runtime/runtime-owner` resolves the executable runtime owner. `PeaRuntimeCapabilities` belongs to runtime. Host code must obtain these from runtime rather than MCP. The `package-direction.guard.test.ts` repo guard enforces these edges. The host may import MCP server creation and transport from `@pe/mcps/server`, and `peaProductTools` for MCP instrumentation. Its existing catalog, route registration, and skill publication imports remain adapter composition; they do not grant MCP ownership of invocation context or runtime capabilities.

The harness child's cwd (the world root) is the agent's working directory, `<state root>\state\Agent` (`hostState().agent`, from the `stateTree` table in `@pe/host-contracts/service-identity`). It is machine state, fixed once and outside every content home (ADR 0037 rule 6), and it holds the harness projections (`.agents/skills`, `.claude/skills`, `.codex/config.toml`). Work (`state\Work`) and Page state (`state\Pages\<slug>`) are machine state beside it. The user root (`userRoot` in `@pe/host-contracts/product-paths`: isolated `PE_TOOLS_PRODUCT_HOME`, else the Documents known folder's `Pe.Tools`; the Revit side reads the same names) holds only authored content. There are three content homes (ADR 0037), none with a marker file (ADR 0064): the user home, the project home the target document's pointer names (bound when `acceptProjectHome` in `product-paths.ts` accepts it; every reader, the picker and the settings identity use that one rule), and the firm home, resolved from `homes.json` `firm`, else the literal default folder in `product-paths.ts` when it exists (`PE_TOOLS_SHARED_ROOT` is a dev override that names it outright). Pods, Pages and Catalogs read `homes()` in that order, an id is unique across them (a twice-claimed id is refused, nothing shadows), and a write goes through the one write door (`writeHome` in `@pe/host-contracts/kinds`) into the home the thing came from. The firm tier of a value lives in `Settings/<owner>.json` (`firmSettingsDir`), firm keys in `keys.json` (`firmKeysPath`, resolved by role in `@pe/host-contracts/shared-keys`), and run output, prior-bytes blobs and other machine state under the state root's `state\` folder (`stateTree`), never in a home. Pea operates inside that product workspace, while scripting tools can continue to default to the Host/Revit scripting workspace key such as `workspaces/default`.

## Authority Model

TypeScript is the bridge and presentation/runtime layer for things that are impractical in C#: agent runtimes, TUI, generated Host RPC surfaces, and local orchestration.

Semantic authority remains in the existing Pe.Tools layers:

- `Pe.Shared.HostContracts` owns public Host operation contracts, DTOs, operation metadata, and generated projections.
- the TypeScript Host owns the local Effect RPC operation surface and process/lifecycle bridge to local product capabilities.
- `Pe.Shared.StorageRuntime` owns C# storage roots, module/document identity, runtime state/output/log files, APS settings lookup, and small settings metadata contracts.
- `Pe.Revit.SettingsRuntime` owns Revit-authored JSON schema generation, schema definitions, validation, field options, and typed settings reads over the TS host document runtime.
- `Pe.Revit.*` packages own Revit document/session behavior and live Revit semantics.
- generated TypeScript packages are projections from those authorities, not independent source truth.

The intended flow is:

```text
TUI / agent / CLI
  -> pea TypeScript runtime
  -> app-local callers or generated Host RPCs over generated Host contracts
  -> TypeScript Host public operations
  -> shared C# contracts / Revit packages / storage runtime
```

## Why Source Exports?

Most TypeScript packages in this workspace are private, repo-local modules. Their purpose is modular design, not npm publication.

Source exports make that explicit:

- internal imports see current source without stale `dist`;
- Vite, Vitest, tsx-like execution, and app builds can consume the same source graph;
- package boundaries remain real package boundaries instead of ad hoc `tsconfig.paths`;
- generated wrappers and runtime seams can be factored without introducing watch-build requirements;
- the workspace stays closer to application development than library release engineering.

Dist-first remains appropriate for:

- installed `pea` payloads;
- web/frontend production bundles;
- package outputs that are intentionally consumed outside the workspace;
- any future package whose default import shape must match installed/published runtime behavior.

For source-exported packages that still need package artifacts, keep `package.json` exports pointed at `src` and set an explicit Vite+ `pack.entry` in `vite.config.ts`. Do not use `pack.exports: true` for private source-export packages; it rewrites package exports back to `dist`.

When non-source exports are needed, use custom export conditions instead of `tsconfig.paths`, typescript project references, pnpm `publishConfig` rewrites, etc. ctrl + click to go to definition is indispensible.

## Generated Code Policy

Generated TypeScript is a projection from C# authority.

`host-contracts` or equivalent should contain generated DTOs, operation catalogs, schemas, and eventually typed RPC surfaces. App code may import generated contracts directly at operation/UI boundaries when that is the simplest way to keep type coupling explicit.

Do not reintroduce a hand-maintained Host wrapper package. Temporary app-local or tools-local callers are acceptable until generated Effect RPC surfaces replace them.

Preferred app dependency direction:

```text
app code
  -> generated Host RPCs or app-local callers
  -> host-contracts projections
  -> TypeScript Host operations
```

Avoid spreading generated import paths into unrelated runtime policy. Generated code should be easy to delete and regenerate without leaving stale files behind.

## Pea UI Posture

The browser chat renders the host's T3 session readings and submits acts through the agent session doors (ADR 0040).

Pea Cloud, WorkOS, and sponsored model access remain product goals, but they must be lazy capabilities. Host startup, thread browsing, subscription or endpoint-provider model access, and Revit/operator dev loops should not require cloud login; use explicit local-only/no-cloud-auth controls when cloud auth would add friction.

## Pea TUI dev loop

`pea beta-tui` must prioritize a usable prompt loop over OpenTUI polish. On the current Windows + zellij path, OpenTUI rendering can prevent zellij-injected stdin from reaching the app even when plain raw stdin panes work. Until that backend issue is resolved, keep `pea beta-tui` defaulting to the line workbench and treat OpenTUI as an opt-in/fallback-rendering experiment.

When proving the beta TUI, use the Pea black-box product lane through the actual PATH command, not a lower-level source runner: launch with `zellij run --cwd <repo> --name pea-beta-tui -- pea beta-tui`, drive input with `zellij action write-chars -p <pane>` plus `zellij action send-keys -p <pane> Enter`, and verify with `zellij action dump-screen -p <pane>`. The minimum proof is startup showing threads, a prompt returning `[done: end_turn]`, `/refresh` updating thread state, and `/load <n|id>` changing the active thread header.
