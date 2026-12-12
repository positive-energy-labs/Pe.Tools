# 0072: Portable Effect v4 Host Core, seven swappable bottom layers, and four mechanical portability gates

Status: accepted · Date: 2026-12-12
Builds on: [ADR 0067](0067-sqlite-substrate-and-t3-plugin-host.md), [ADR 0068](0068-post-foundation-refinements.md), and [ADR 0071](0071-stateless-reads-real-scope-work-and-active-work-route.md).
Preserves: [ADR 0046](0046-a-product-lives-in-one-folder.md), [ADR 0049](0049-effect-identity-belongs-to-the-effect-owner.md), [ADR 0050](0050-workflow-owns-durable-commands.md), [ADR 0063](0063-a-place-is-a-host-record-the-address-names-it.md), [ADR 0065](0065-reset-only-rejected-host-state.md), [ADR 0070](0070-hybrid-tactile-ui-base.md), and ADR 0067's deferral of `@alchemy.run/domain`.

## Context

After landing the SQLite substrate, `@pe/ui`, stateless reads, and purging ~99.7K lines of mocked unit tests, the TypeScript host runtime stack (`apps/host`, `host-internal`, `mcps`, `runtime`, `browser`) still carries **79.9K prod LOC** (`~149K` total TS platform source outside MEP domain engines and 3D `scene/`). Four structural leaks drive that mass and prevent one codebase from running identically on local Windows desktop, zero-mock in-memory tests, and future cloud hosting (Cloudflare Durable Objects + R2 + remote Revit tunnels):

1. **Duplicated host machinery:** four overlapping 5s SDK pollers and a shadow dispatch queue, a 3.4K `ActionJournal` carrying post-restart callback plumbing beside `pe.db`, an 8.3K recording/history stack conflating digest-keyed heavy-read caching with `?at=` checkpoints, and multi-pass `/pe/*` HTTP routing.
2. **Partial Effect pierced by process globals:** Effect v4 covers only ~15% of `ts/` files while `hostOwnership`, `hostPeDb()`, `hostState()`, and six mutable registries stay module-global; `pe.db` `home_write` rows persist raw OS paths (`C:\...`, `G:\...`).
3. **Double-bridging seams:** `/pe/mcp` runs inside the host process yet calls `fetch("http://127.0.0.1:...")` back into the same host across 14 files (dragging in `AsyncLocalStorage`, `contextFetch`, and disk outbox hacks); `builtin-inputs.ts` builds five Effect services and immediately flattens them into Promises (`runPods`) for `reads/evaluator.ts`.
4. **No mechanical portability falsifier:** Wave 1 proved that an unguarded persistence layer can be built and tested while production silently bypasses it.

A local Windows `Pe.Host` is already isomorphic to a single-instance Cloudflare Durable Object: single-threaded JS loop, synchronous single-writer Drizzle SQLite (`pe.db`), SHA-256 content-addressed blobs beside it, monotonic `seq` feed, and an HTTP+SSE Revit bridge. Removing the globals and double-bridges collapses ~38K–41K prod LOC today while making future cloud deployment a thin adapter layer rather than a rewrite.

## Decision

1. **Collapse host machinery first, then physically separate `@pe/host-core` from `ts/apps/host`:**
   - Collapse `ActionJournal` directly onto `pe.db` `command`/`op_attempt` rows with pre-declared Work retirement data; collapse SDK supervision into one SSE `RevitFleet`; split digest-keyed Heavy-Read Cache (3D Space, Loaded Families) from SQLite Checkpoint History (`?at=`); delete zombie `POST /pe/reading`; collapse `/pe/*` routing to single-pass; move `family-actions.ts` into its product adapter; move `/pe/mcp` onto direct in-process Effect calls.
   - Extract **`ts/packages/host-core`** for all portable business logic (`WorkService`, `ActionJournal`, `FactFeed`, `ReadDoor`, `Homes/Pods/Settings`, `AdmissionPolicy`, thin product host runners, and Web-Standard `Request -> Response` / WS / `/pe/mcp` doors). Keep **`ts/apps/host`** as the thin Windows/Node desktop adapter shell.
   - Keep `@pe/browser` and the Revit web scrapers intact as **local desktop tool adapters** registered by `ts/apps/host` behind clean extension ports—never imported by `@pe/host-core`.

2. **Seal all platform I/O behind seven narrow Effect v4 bottom-layer services (domain-shaped, SQL private inside stores):**
   - `AuthorityDb` — synchronous Drizzle `sqlite-core` transactions wrapped in `Effect<A, PeDbError>`, structurally compatible with both `drizzle-orm/node-sqlite` (desktop) and `drizzle-orm/durable-sqlite` (future `ProjectDO`/`FirmDO`).
   - `CacheDb` — rebuildable local SQLite digest/spatial index (`cache.db`).
   - `BlobStore` — async Effect SHA-256 CAS (`local` disk today, R2 later).
   - `ContentStore` — logical `{ tier, homeId, relPath }` CAS reads/writes/watches (absorbing `Documents`/`G:\` and Google Drive guards locally; DO manifests + R2 later).
   - `RevitTransport` — swappable discovery and wire transport beneath a single generated typed `RevitOps` Effect client (loopback HTTP+SSE today; outbound WSS/Tunnel Remote Revit Relay later).
   - `AuthPrincipal` — request principal, `RunRegistry` Stop enforcement, and egress credential broker (`p3` + Aperture today; OAuth + firm egress secret proxy later).
   - `RuntimeEnv` — `Clock`, `Tracer`/OTel spans, and runtime config (one shared Layer boot graph for both `host-program.ts` and `plugin.ts`).

3. **Product seam:** Keep `ts/products/*/domain` 100% pure synchronous TypeScript and `ts/products/*/contract` on Zod. Convert the five thin `ts/products/*/host` read/command adapters onto Effect handlers so reads get compile-time read-only privilege (`R` excludes write services) and automatic fiber-scoped `FeedDep` capture, deleting `builtin-inputs.ts`, `runPods`, `reads/evaluator.ts`, and `runtime/demand.ts`.

4. **Enforce portability with four mechanical gates in `verify`:**
   - **Gate 1 (zero-Node core):** `@pe/host-core` compiles with `"types": []` and zero Node-only dependencies.
   - **Gate 2 (neutral bundle):** bundling `@pe/host-core` + all `products/*/host` with `--platform=neutral` fails on any transitive `node:fs`, `node:http`, `node:async_hooks`, `node:child_process`, `node:os`, or `node:sqlite` import.
   - **Gate 3 (two-instance in-process harness):** two independent `@pe/host-core` instances run concurrently inside one JS process on `InMemoryTestLayer` (`:memory:` SQLite, `MemCAS`, `FakeRevitTransport`, `TestClock`) with `globalThis.fetch` throwing on any loopback URL—proving zero module globals, zero self-HTTP, and two real implementations for every port with zero `vi.mock`.
   - **Gate 4 (data & Drizzle ratchets):** oxlint bans raw `.prepare()` and `hostPeDb()` inside `@pe/host-core`; SQL `CHECK` constraints on `pe.db` forbid OS path prefixes (`C:\`, `G:\`, `\`); a compile-only `tsc` probe checks `AuthorityDb` against Cloudflare DO SQLite's structural interface with zero runtime dependency.

5. **Explicitly rejected / deferred:**
   - Do **not** install the `alchemy` npm package until the Cloud Phase begins (avoids beta churn and a third Effect pin beside `p3` `4.1.5` and `Pe.Tools` `4.2.0`).
   - Keep `@alchemy.run/domain`, `FoldKit`, declarative IaC reconciliation over co-authored Revit models, and a Zod-to-Effect-Schema rewrite rejected.

## Consequences

- Targets **−38K to −41K net prod LOC** while preserving 100% of MEP products, `@pe/browser`, Revit web scrapers, Timeline/History (`?at=`), and `@pe/ui` tactile components (tracked in [docs/features/host/LEDGER.md](../features/host/LEDGER.md)).
- A future cloud backend (`ProjectDO` + `FirmDO` + R2 + Remote Revit Relay + Credential Proxy, deployed with Alchemy IaC) lands as ~2K–3.5K LOC of bottom-layer adapters with zero `@pe/host-core` rewrites, and cuts host/MCP wiring for Products #6–#50 by ~70%.
- Intentionally breaks compile across deleted `hostPeDb()`, `hostState()`, `builtin-inputs.ts`, `reads/evaluator.ts`, `action-dispatch.ts`, and loopback `packages/mcps` fetchers so no dual paths survive.

## Amendment (2026-12-12, Kickoff Refinement)

This refines Decisions 1, 2 and 4 before any subsystem moves. Where it differs, it wins.

1. **Ports first, rebuild once.** The ports, Gates 1, 2 and 4, and the Gate 3 harness skeleton land before any subsystem is rebuilt. Each subsystem (`ActionJournal`, `RevitFleet`, Heavy-Read Cache and Checkpoint History, the HTTP doors) is then rebuilt once, directly inside `@pe/host-core`, instead of being collapsed in `ts/apps/host` and moved a second time.
2. **Five narrow bottom ports replace the seven layers.** [`ports.ts`](../../ts/packages/host-core/src/ports.ts) is the only contract a shell provides:
   - `AuthorityDb` / `CacheDb`: one `Db` shape (`read`, `tx`) over a `CoreDb` that picks only Drizzle's query builders. Callbacks are `Sync<A>`, so a Promise-returning callback fails to compile, matching a Durable Object's `transactionSync`. Nested `.transaction()` and raw `.run()` are not reachable.
   - `BlobStore`: SHA-256 CAS, verified on read. Content hashes are branded `Sha256` values, minted only by the sync pure-JS `sha256Hex` or by a `BlobStore`.
   - `ContentStore`: person-authored files by logical `{ tier, homeId, relPath }`, with compare-and-swap writes and a hint-only `changes` stream.
   - `RevitTransport`: roster plus a dumb wire (`exchange`, `events`); verdict decoding stays in core.
   - `PrincipalVerifier` / `Credentials`: the auth edge. Core never holds a secret.
   - `Clock` and `Tracer` are Effect 4.2 built-ins, not ports. `HostConfig` is a plain value with no OS path, pid or executable.
3. **`HostContributions` is the only extension seam.** It is three lists (`routes`, `tools`, `steps`), and a route that clashes with a core prefix fails the boot. Desktop-only capabilities are typed optional service tags in [`contributions.ts`](../../ts/packages/host-core/src/contributions.ts): `PagePreviewCapturer` and `RhvacRunner`, each with an `unavailable` Layer for cloud and Gate 3. `@pe/browser`, the Revit web scrapers, RHVAC and the `pe-revit` CLI steps live only in `ts/apps/host/src/local/`.
4. **Stop is core policy.** `RunRegistry` Stop enforcement is part of `@pe/host-core` and cannot be swapped. `PrincipalVerifier.verify` reports `stopRequested` at admission, and its `runs` stream only feeds cancellation.
5. **The gates are mechanical.** Gate 1 is `packages/host-core/tsconfig.json` (`types: []`, `lib: ES2023 + WebWorker`) plus `ts/tests/repo-guards/src/host-core.guard.test.ts`. Gate 2 is `ts/scripts/check-neutral-bundle.ts`: Rolldown with `platform: "neutral"` and the workerd conditions, red on any Node builtin or unresolved import. Its product-host targets switch on in Wave 3. Gate 4 is the `pe-boundaries/host-core` oxlint rule plus the compile-only `tsconfig.do-compat.json` probe against `drizzle-orm/durable-sqlite` and `drizzle-orm/node-sqlite`. All of them run in `ts/scripts/gate.ts`.
