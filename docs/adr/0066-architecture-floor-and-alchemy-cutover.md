# 0066 Architecture floor and Alchemy cutover

Status: accepted · Date: 2026-12-06

## Context

`Pe.Tools` (376K shipped LOC) and `Pe.Revit.Sdk` (50K shipped LOC) carry ~426K lines of shipped implementation, while the irreducible MEP/Revit capability core is roughly **~105K–135K LOC**. The remaining ~70% is local distributed-systems and bespoke-engine tax across four desktop processes, two parallel Revit bridges, two UI stacks (WPF + WebView2/React), four overlapping schema runtimes (`NJsonSchema`, `Zod`, `Effect Schema`, `Ajv`), flat JSON persistence with spin-locks, and 10.5K LOC of T3 sidecar translation glue. Swapping libraries inside those seams yields only marginal savings; the seams themselves must collapse.

## Decision

Adopt the **~105K–135K LOC capability core** as a standing architectural compass and converge `Pe.Tools` and `Pe.Revit.Sdk` onto **five non-overlapping layers**, cutting over `ts/` to **Effect 4.2.0** and **Alchemy (`@alchemy.run/domain` + `EffectUI`)**:

1. **Layer 1 — One Revit Door & Converged SDK (`Pe.Revit.Sdk` + `Pe.App`):** All product operations run through `Pe.Revit.Sdk`'s loopback HTTP + SSE bridge (carrying native `touched` and `evidence` fields on `OpAttempt`/`OpReceipt`, 16 MiB streaming body cap, and disk artifact refs), retiring `Pe.Tools`' parallel WebSocket bridge. Inside Revit, pre-warmed WebView2 palettes replace WPF (`Pe.Revit.Ui`). `Pe.Tools` consumes canonical SDK client packages directly.
2. **Layer 2 — One Schema Authority & Interop Boundary:** Complete [ADR 0051](0051-csharp-generates-effect-schema.md) via a compile-time Roslyn generator emitting Effect Schema from C# `[Op]` DTOs, retiring runtime `NJsonSchema`, `Zod`, `schema-core`, and checked-in generated files. `Pe.Aps` is the sole Autodesk OAuth owner.
3. **Layer 3 — Alchemy Domain + `EffectUI` on Local `node:sqlite` WAL:** `@alchemy.run/domain` on local `node:sqlite` WAL is the sole app state model (retiring flat-file JSON stores, spin-loops, and 6-layer rule duplication). Revit is modeled strictly as `Domain.ExternalSystem`; Alchemy IaC is restricted to Pe-owned declarative outputs.
4. **Layer 4 — Pe MEP Shell + Thin Headless T3 Fork:** Pe owns its MEP-first UI shell. A thin additive T3 fork (<200 LOC: `@t3tools/contracts` exports + `extraMcpServers`/env hook, out-of-process) replaces ~8–9K LOC of host engine glue while providing multi-harness execution and native `guest/`/`peer/` sharing.
5. **Layer 5 — Vertical Engine Swaps:** Adopt focused libraries for machinery (`parse5`, `dockview`, `cmdk`, `camera-controls`, `three-mesh-bvh`, `agent-browser`, `Velopack`) while keeping 3D rendering imperative outside `EffectUI`.

### Non-Negotiable Physics Laws
1. **Revit is untrusted, co-authored, and single-threaded ([ADR 0050](0050-workflow-owns-durable-commands.md)):** Only native observation (`OpAttempt` + `AttemptSaveEvidence` + `touched` IDs) settles a write; lost replies stay open.
2. **Never embed V8/Node in `Revit.exe`:** Preserve out-of-proc `Pe.Host` and `Pe.Revit.Loader`'s staged-until-restart assembly custody across `net48` and `net8.0`.
3. **Engineering math & exact geometry have silent precision cliffs:** Libraries own machinery; Pe retains audited MEP physics and exact geometric witnesses.
4. **Ownership dictates retry & reconciliation safety:** Automated reconciliation applies only to Pe-owned declarative outputs, never designer edits; UI primitives preserve DOM accessibility.
5. **Local durability & per-record isolation ([ADR 0065](0065-reset-only-rejected-host-state.md)):** SQLite stays under the machine-local state root (WAL, `synchronous=FULL`, `busy_timeout`), failing closed on corrupt fences and isolating per-row decode failures.

### Standing Governance Laws
1. **No "Both Exist" merges:** Every wave closes only when the displaced path is deleted in the same milestone.
2. **Fix boundaries over ~1,500 LOC of glue:** Collapse ownership or add clean exports rather than maintaining translation layers.
3. **Never outsource physics without a differential witness:** Live probes must prove parity before replacing domain math or geometry.
4. **Move ≠ Delete:** Shifting code into `Pe.Revit.Sdk` or the T3 fork scores zero unless a duplicate disappears.
5. **Real proof over plausibility & compass tracking:** Every wave closes on a hard falsifier gate on the real surface and tracks net shipped LOC across both repos against the ~105K–135K floor.

## Consequences

- `ts/` upgrades from `effect@4.0.2` to `effect@4.2.0` as the entry gate for Alchemy compatibility; `z3-solver` and `oxc-parser` stay out of the browser bundle.
- Execution proceeds in sequenced waves with hard falsifier gates (tracked while active in [docs/features/substrate/MAP.md](../features/substrate/MAP.md)), starting with Wave 0 (Day-0 deletions, canonical SDK clients, `parse5`, Effect 4.2.0) and Wave 1 (One Revit Door & SDK convergence).
- `Pe.Tools` retains its own MEP UI shell and `host-world` visualizer (evolving to subscribe to live Alchemy events) while shedding redundant bridges, UI stacks, schema runtimes, and sidecar translation layers.
