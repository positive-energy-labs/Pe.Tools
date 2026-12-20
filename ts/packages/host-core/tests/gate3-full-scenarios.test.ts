import {
  bindWork,
  SPACE_PROPOSALS_ROUTE,
  canonicalRouteInput,
  documentKeySchema,
  type Claim,
  type DocumentKey,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { workContentBytes, type SelectionOrigin } from "../src/selection/index.ts";
import type { HumanVia } from "../src/identity.ts";
/**
 * Gate 3: Full Composed Two-Instance Scenarios (ADR 0072).
 *
 * Boots Host A and Host B concurrently in ONE JS process on the real `hostCoreLayer(...)` +
 * `createInMemoryTestLayer(...)` (`:memory:` Drizzle SQLite with real desktop DDL/CHECKs/triggers,
 * MemCAS, MemContentStore, FakeRevitTransport, TestClock) + `makeInProcDoor(...)` — sharing ONE
 * `Layer.MemoMap` to prove `Layer.fresh` isolation — with `globalThis.fetch` throwing on any
 * `127.0.0.1` / `localhost` URL. Zero mocks (`vi.mock`, `vi.fn`, `vi.spyOn`, etc.).
 *
 * Proves zero cross-contamination between Host A and Host B across all 8 Gate 3 invariants:
 *   1. Real HTTP + in-proc `/pe/mcp` (`http://pe.invalid`) + live event/fact feed
 *   2. Two-guard held actions (`synchronize` & `discard` — ADR 0038 / ADR 0052)
 *   3. Single-use receipt burn
 *   4. Mid-write `RevitTransport` disconnect + `GET /op/:id` recovery (Cases A & B)
 *   5. `A -> B -> A` `home_write.seq` undo + SQL `CHECK` rejecting OS paths
 *   6. Paired-client `readOnly` write refusal (`P-021`) + `guest` refusal + agent downgrade + `via`
 *   7. Live Stop cancellation (`P-029` cancel-before-run + `P-042` run-level Stop + Work refusal)
 *   8. `HeavyReadCache` key isolation + stale `latest` + `CheckpointHistory` `?at=` & compare-now
 */

import { eq, inArray, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Scope,
  Stream,
} from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect } from "vite-plus/test";
import { z } from "zod";
import { HEAVY_READ_KINDS, cacheKey, jsonCacheCodec } from "../src/cache/index.ts";
import { DesignAlternatives, historyKv } from "../src/history/index.ts";
import { homeWrite } from "../src/homes/index.ts";
import {
  ActionJournal,
  AuthorityDb,
  CheckpointHistory,
  ContentStore,
  DbError,
  DesignSelectionResolver,
  FeedDeps,
  HeavyReadCache,
  HomeRead,
  HomesService,
  HostConfig,
  IN_PROC_BASE_URL,
  ReadDoor,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RevitTransport,
  RunRegistry,
  SPACE_OBSERVATION_SCHEMA,
  SPACE_SNAPSHOT_INPUT_SCHEMA,
  SpaceObservations,
  SpaceRunner,
  SpaceStagingInbox,
  TransportLost,
  WorkRead,
  WorkWrite,
  defineWorkWrite,
  hostCoreLayer,
  identify,
  makeInProcDoor,
  querySpace,
  sha256Hex,
  valueHashOf,
  writer,
  writerFromContext,
  type Command,
  type ConfirmationToken,
  type ContentAddress,
  type CorePorts,
  type CoreServices,
  type FleetEvent,
  type HeldActionKind,
  type HomeEdit,
  type HostCoreOptions,
  type RequestIdentityValue,
  type RevitRoster,
  type RevitSessionRef,
  type SpaceCapture,
  type SpaceQueryInput,
  type SpaceRunnerRequest,
  type Verified,
  type WireRequest,
  type Writer,
} from "../src/index.ts";
import { valueAt } from "../src/journal/json.ts";
import { defineRead } from "../src/reads/index.ts";
import { effectTest } from "./effect-test.ts";
import {
  createInMemoryTestLayer,
  makeDurableStorage,
  peDbSchema,
  type DurableStorage,
  type InMemoryHostControls,
} from "./in-memory-layer.ts";

/* ── Shared constants & helpers ────────────────────────────────────────────────────────────── */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const DOC: DocumentKey = documentKeySchema.parse(
  "cloud:model-11111111-1111-1111-1111-111111111111",
);
const SESSION = "sess-1";
const FENCE = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 };
/** A loaded link has its own opening; Revit reports it from the host's sources, not the roster. */
const LINK_FENCE = { incarnationId: "inc-1", openId: "open-link-1", keyEpoch: 1 };
/** A link Revit reads loaded: `spaceCapture`'s one placement (`link-1`), at `LINK_AT` unless moved. */
interface LoadedLink {
  readonly key: DocumentKey;
  readonly revision: number;
  readonly toHost?: ReadonlyArray<number>;
}
const FAMILIES_WORK: WorkKey = bindWork("families", DOC);
const ROOMS_WORK: WorkKey = bindWork("rooms", DOC);

/** The saved side of one History point of `DOC`. */
const savedAt = (id: string, document: DocumentKey = DOC) => ({
  document,
  target: { kind: "point" as const, id },
  intent: "saved" as const,
  origin: { kind: "observed" as const },
});

const OWNER: Verified = { kind: "person", role: "owner", login: "alice" };
const CLIENT: Verified = { kind: "person", role: "client", login: "bob", device: "ipad" };
const GUEST: Verified = { kind: "person", role: "guest" };

const agentPrincipal = (
  initiator: "owner" | "client" | "guest",
  thread: string,
  turn: string | null,
  extra: Partial<Extract<Verified, { kind: "agent" }>> = {},
): Verified => ({
  kind: "agent",
  thread,
  turn,
  stopRequested: false,
  ancestors: [],
  initiator,
  ...extra,
});

const makeSession = (
  sessionId: string,
  pid: number,
  overrides: Partial<RevitSessionRef> = {},
): RevitSessionRef => ({
  sessionId,
  process: {
    id: pid,
    startUtcUnixMs: 1_700_000_000_000,
    instanceId: `inst-${sessionId}-${pid}`,
  },
  year: 2026,
  sdkSessionId: `sdk-${sessionId}-${pid}`,
  buildStamp: "gate3-stamp",
  selector: { lane: "test", serviceName: sessionId, sourceRoot: null, installedRoot: null },
  ...overrides,
});

const sseSnapshot = (
  seq: number,
  changeRevision: number,
  options?: {
    readonly title?: string;
    readonly event?: string;
    readonly keyEpoch?: number;
  },
) =>
  JSON.stringify({
    ...(options?.event ? { event: options.event } : {}),
    incarnationId: FENCE.incarnationId,
    seq,
    documents: [
      {
        openId: FENCE.openId,
        key: DOC,
        source: DOC,
        fence: { ...FENCE, keyEpoch: options?.keyEpoch ?? FENCE.keyEpoch },
        title: options?.title ?? "Hospital.rvt",
        isActive: true,
        changeRevision,
        hosts: [],
      },
    ],
  });

const jsonWire = (status: number, payload: unknown) => ({
  status,
  body: encoder.encode(JSON.stringify(payload)),
});

interface WireExchangeRecord {
  readonly sessionId: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: string;
}

type ComposedContext = Context.Context<CoreServices | CorePorts>;

interface ComposedHost {
  readonly name: string;
  readonly ctx: ComposedContext;
  readonly controls: InMemoryHostControls;
  readonly exchanges: ReadonlyArray<WireExchangeRecord>;
}

const feedDepsSink = Layer.succeed(FeedDeps, {
  record: () => Effect.void,
  consume: () => Effect.void,
});

interface BootHostSpec {
  readonly name: string;
  readonly core?: HostCoreOptions;
  /** Reopen this authority SQLite and blob bytes: a host restart over the same pe.db and CAS. */
  readonly durable?: DurableStorage;
  /** Optional custom transport wrapper layered over the in-memory `RevitTransport`. */
  readonly wrapTransport?: (
    base: RevitTransport["Service"],
  ) => Effect.Effect<RevitTransport["Service"]>;
}

/** Boots one composed host into `scope` over the in-memory ports (or reopened durable storage). */
const bootHost = (spec: BootHostSpec, memo: Layer.MemoMap, scope: Scope.Scope) =>
  Effect.gen(function* () {
    const memory = createInMemoryTestLayer({
      serviceName: spec.name,
      ...(spec.durable ? { durable: spec.durable } : {}),
    });
    const exchanges: WireExchangeRecord[] = [];

    const observedTransport = Layer.effect(
      RevitTransport,
      Effect.gen(function* () {
        const raw = yield* RevitTransport;
        const wrapped = spec.wrapTransport ? yield* spec.wrapTransport(raw) : raw;
        return RevitTransport.of({
          roster: wrapped.roster,
          events: wrapped.events,
          exchange: (sessionId, request: WireRequest) =>
            Effect.suspend(() => {
              exchanges.push({
                sessionId,
                method: request.method,
                path: request.path,
                ...(request.body !== undefined ? { body: request.body } : {}),
              });
              return wrapped.exchange(sessionId, request);
            }),
        });
      }),
    ).pipe(Layer.provide(memory.layer));

    const ports = Layer.mergeAll(memory.layer, observedTransport);
    const ctx: ComposedContext = yield* Layer.buildWithMemoMap(
      hostCoreLayer(spec.core).pipe(Layer.provideMerge(ports)),
      memo,
      scope,
    );

    return { name: spec.name, ctx, controls: memory.controls, exchanges } satisfies ComposedHost;
  });

/**
 * Boots Host A and Host B concurrently in ONE process sharing ONE `Layer.MemoMap`, proving
 * `hostCoreLayer`'s `Layer.fresh` isolation on every scenario.
 */
const bootTwoHosts = (specA: BootHostSpec, specB: BootHostSpec) =>
  Effect.gen(function* () {
    const memo = yield* Layer.makeMemoMap;
    const scope = yield* Scope.Scope;
    const buildOne = (spec: BootHostSpec) => bootHost(spec, memo, scope);

    const [a, b] = yield* Effect.all([buildOne(specA), buildOne(specB)], {
      concurrency: "unbounded",
    });

    // Sanity invariant: never share a CoreService or AuthorityDb incarnation between Host A and Host B.
    expect(Context.get(a.ctx, AuthorityDb).incarnation).not.toBe(
      Context.get(b.ctx, AuthorityDb).incarnation,
    );
    expect(Context.get(a.ctx, ActionJournal) === Context.get(b.ctx, ActionJournal)).toBe(false);
    expect(Context.get(a.ctx, RevitFleet) === Context.get(b.ctx, RevitFleet)).toBe(false);
    expect(Context.get(a.ctx, ReadDoor) === Context.get(b.ctx, ReadDoor)).toBe(false);

    return { a, b };
  });

/** Bounded cooperative settle for background PubSub/stream fibers. */
const settle = <E, R, E2 = never, R2 = never>(
  done: Effect.Effect<boolean, E, R>,
  poke: Effect.Effect<void, E2, R2> = Effect.void as Effect.Effect<void, E2, R2>,
) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200; i++) {
      if (yield* done) return;
      yield* poke;
      for (let j = 0; j < 5; j++) yield* Effect.yieldNow;
    }
    return yield* Effect.die(new Error("Gate 3 condition never settled"));
  });

const openDocument = (
  host: ComposedHost,
  pid: number,
  title = "Hospital.rvt",
  changeRevision = 1,
  links: ReadonlyArray<LoadedLink> = [],
) =>
  Effect.gen(function* () {
    const fleet = Context.get(host.ctx, RevitFleet);
    host.controls.revit.setLinks(
      SESSION,
      DOC,
      links.map((l) => ({
        linkUniqueId: "link-1",
        basis: { key: l.key, source: l.key, fence: LINK_FENCE, revision: l.revision },
        toHost: l.toHost ?? LINK_AT,
      })),
    );
    yield* host.controls.revit.addSession(makeSession(SESSION, pid));
    yield* settle(
      Effect.map(fleet.roster, (r) => r.documents.length === 1),
      host.controls.revit.pushEvent(SESSION, sseSnapshot(0, changeRevision, { title })),
    );
  });

const identifyOn = (host: ComposedHost, verified: Verified, via: HumanVia = "local") =>
  identify(verified, crypto.randomUUID(), via).pipe(Effect.provide(host.ctx));

const mintWriter = (host: ComposedHost, id: RequestIdentityValue) =>
  writer(id).pipe(Effect.provide(host.ctx));

const refusalOf = <A>(effect: Effect.Effect<A, Refused>) =>
  effect.pipe(
    Effect.flip,
    Effect.map(({ status, problem, message }) => ({ status, problem, message })),
  );

const countTable = (host: ComposedHost, table: SQLiteTable) =>
  Context.get(host.ctx, AuthorityDb)
    .read((db) =>
      Number(
        db
          .select({ n: sql<number>`count(*)` })
          .from(table)
          .get()!.n,
      ),
    )
    .pipe(Effect.orDie);

const attemptRows = (host: ComposedHost, commandId: string) =>
  Context.get(host.ctx, AuthorityDb)
    .read((db) =>
      db
        .select({
          id: peDbSchema.opAttempt.id,
          state: peDbSchema.opAttempt.state,
          dispatchedMs: peDbSchema.opAttempt.dispatchedMs,
          evidenceSha: peDbSchema.opAttempt.evidenceSha,
        })
        .from(peDbSchema.opAttempt)
        .where(eq(peDbSchema.opAttempt.commandId, commandId))
        .orderBy(peDbSchema.opAttempt.ord)
        .all(),
    )
    .pipe(Effect.orDie);

const userHomeOf = (host: ComposedHost) =>
  Context.get(host.ctx, ContentStore).homes.pipe(
    Effect.map((homes) => homes.find((h) => h.tier === "user")!),
    Effect.orDie,
  );

const homeEdit = (
  at: ContentAddress,
  text: string | null,
  prior: string | null | "any",
): HomeEdit => ({
  at,
  bytes: text === null ? null : encoder.encode(text),
  expect: prior === "any" ? "any" : { priorSha256: prior === null ? null : sha256Hex(prior) },
});

const readHomeText = (host: ComposedHost, at: ContentAddress) =>
  Context.get(host.ctx, ContentStore)
    .read(at)
    .pipe(
      Effect.map((opt) => (Option.isSome(opt) ? decoder.decode(opt.value.bytes) : null)),
      Effect.orDie,
    );

const workDocOf = (host: ComposedHost, key: WorkKey) =>
  Context.get(host.ctx, WorkRead)
    .get(key)
    .pipe(
      Effect.provide(feedDepsSink),
      Effect.map((w) => w.doc),
    );

const executeCommand = <I, P>(
  host: ComposedHost,
  command: Command<I, P>,
  input: I,
  by: Writer,
  options?: { readonly id?: string; readonly wait?: boolean },
) =>
  Context.get(host.ctx, ActionJournal)
    .execute(command, input, by, options)
    .pipe(Effect.provide(feedDepsSink), Effect.provide(host.ctx));

const responseJson = (res: Response) =>
  Effect.promise(() => res.json() as Promise<Record<string, unknown>>);

const expectTypeError = (run: () => Promise<unknown>) =>
  Effect.promise(() =>
    run().then(
      () => "resolved",
      (err: unknown) => (err instanceof TypeError ? `TypeError: ${err.message}` : String(err)),
    ),
  );

/* ── Gate 3 Full Composed Scenarios ────────────────────────────────────────────────────────── */

describe("Gate 3: Full composed two-instance scenarios (hostCoreLayer + makeInProcDoor)", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(url)) {
        throw new Error(`Gate 3 forbids loopback self-HTTP: ${url}`);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /* ── Scenario 1 ──────────────────────────────────────────────────────────────────────────── */

  effectTest(
    "Scenario 1: Real HTTP + in-proc /pe/mcp (http://pe.invalid) + live event/fact feed isolation",
    () =>
      Effect.gen(function* () {
        const makeSummaryRead = () =>
          defineRead({
            key: "gate3.summary",
            input: z.object({ homeId: z.string() }),
            run: ({ homeId }) =>
              Effect.gen(function* () {
                const docs = yield* (yield* RevitRead).documents;
                const work = yield* (yield* WorkRead).get(FAMILIES_WORK);
                const settings = yield* (yield* HomeRead).file({
                  tier: "user",
                  homeId,
                  relPath: "Settings/ui.json",
                });
                return {
                  titles: docs.map((d) => `${d.title}@r${d.changeRevision}`),
                  workRevision: work.revision,
                  workDoc: work.doc,
                  settings: Option.isSome(settings) ? decoder.decode(settings.value.bytes) : null,
                };
              }),
          });

        // A gated read on Host A proves FactClock drift forces re-evaluation when a dep moves mid-read.
        const gatedStartedA = yield* Deferred.make<void>();
        const gatedReleaseA = yield* Deferred.make<void>();
        let gatedEvaluationsA = 0;
        const gatedReadA = defineRead({
          key: "gate3.gated-settings",
          input: z.object({ homeId: z.string() }),
          run: ({ homeId }) =>
            Effect.gen(function* () {
              gatedEvaluationsA += 1;
              const file = yield* (yield* HomeRead).file({
                tier: "user",
                homeId,
                relPath: "Settings/ui.json",
              });
              yield* Deferred.succeed(gatedStartedA, undefined);
              yield* Deferred.await(gatedReleaseA);
              return {
                eval: gatedEvaluationsA,
                text: Option.isSome(file) ? decoder.decode(file.value.bytes) : null,
              };
            }),
        });

        const { a, b } = yield* bootTwoHosts(
          { name: "s1-host-a", core: { reads: [makeSummaryRead(), gatedReadA] } },
          { name: "s1-host-b", core: { reads: [makeSummaryRead()] } },
        );

        yield* Effect.all([
          openDocument(a, 1101, "AlphaTower.rvt"),
          openDocument(b, 2202, "BetaClinic.rvt"),
        ]);

        const mountRoutes = (host: ComposedHost) =>
          makeInProcDoor(
            Layer.mergeAll(
              HttpRouter.add(
                "GET",
                "/pe/summary",
                Effect.gen(function* () {
                  const req = yield* HttpServerRequest.HttpServerRequest;
                  const url = new URL((req.source as Request).url);
                  const homeId = url.searchParams.get("homeId") ?? "";
                  const answer = yield* (yield* ReadDoor).value({
                    read: "gate3.summary",
                    args: { homeId },
                  });
                  return HttpServerResponse.jsonUnsafe({
                    host: (yield* HostConfig).serviceName,
                    answer,
                  });
                }).pipe(
                  Effect.catchTag("Refused", (r) =>
                    Effect.succeed(
                      HttpServerResponse.jsonUnsafe({ problem: r.problem }, { status: r.status }),
                    ),
                  ),
                ),
              ),
              HttpRouter.add(
                "POST",
                "/pe/work",
                Effect.gen(function* () {
                  const body = (yield* Effect.orDie(
                    (yield* HttpServerRequest.HttpServerRequest).json,
                  )) as { readonly marker: string; readonly expectedRevision: number };
                  const by = yield* writerFromContext;
                  const put = yield* (yield* WorkWrite).put(
                    FAMILIES_WORK,
                    { doc: { marker: body.marker }, expectedRevision: body.expectedRevision },
                    by,
                  );
                  return HttpServerResponse.jsonUnsafe({
                    host: (yield* HostConfig).serviceName,
                    revision: put.revision,
                    doc: put.doc,
                  });
                }).pipe(
                  Effect.catchTag("Refused", (r) =>
                    Effect.succeed(
                      HttpServerResponse.jsonUnsafe({ problem: r.problem }, { status: r.status }),
                    ),
                  ),
                ),
              ),
              HttpRouter.add(
                "GET",
                "/pe/homes",
                Effect.gen(function* () {
                  const id = yield* RequestIdentity;
                  const config = yield* HostConfig;
                  const homes = yield* (yield* ContentStore).homes.pipe(Effect.orDie);
                  return HttpServerResponse.jsonUnsafe({
                    host: config.serviceName,
                    requestId: id.requestId,
                    caller: id.caller,
                    url: ((yield* HttpServerRequest.HttpServerRequest).source as Request).url,
                    homeIds: homes.map((h) => h.homeId),
                  });
                }),
              ),
            ),
          ).pipe(Effect.provide(host.ctx));

        const [doorA, doorB] = yield* Effect.all([mountRoutes(a), mountRoutes(b)], {
          concurrency: "unbounded",
        });

        const ownerA = yield* identifyOn(a, OWNER, "local");
        const ownerB = yield* identifyOn(b, OWNER, "local");
        const userHomeA = yield* userHomeOf(a);
        const userHomeB = yield* userHomeOf(b);

        // Concurrent HTTP writes + typed client calls across Host A & Host B (zero loopback HTTP).
        const [writeA, writeB, clientHomesA, clientHomesB] = yield* Effect.all(
          [
            Effect.promise(() =>
              doorA.fetch(ownerA)("/pe/work", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ marker: "only-on-A", expectedRevision: 0 }),
              }),
            ).pipe(Effect.flatMap(responseJson)),
            Effect.promise(() =>
              doorB.fetch(ownerB)("/pe/work", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ marker: "only-on-B", expectedRevision: 0 }),
              }),
            ).pipe(Effect.flatMap(responseJson)),
            Effect.promise(() =>
              doorA.client(ownerA).response("homes.get", { params: undefined, query: {} }),
            ).pipe(Effect.flatMap(responseJson)),
            Effect.promise(() =>
              doorB.client(ownerB).response("homes.get", { params: undefined, query: {} }),
            ).pipe(Effect.flatMap(responseJson)),
          ],
          { concurrency: "unbounded" },
        );

        expect(writeA).toEqual({ host: "s1-host-a", revision: 1, doc: { marker: "only-on-A" } });
        expect(writeB).toEqual({ host: "s1-host-b", revision: 1, doc: { marker: "only-on-B" } });
        expect(clientHomesA).toMatchObject({
          host: "s1-host-a",
          requestId: ownerA.requestId,
          url: `${IN_PROC_BASE_URL}/pe/homes`,
        });
        expect(clientHomesB).toMatchObject({
          host: "s1-host-b",
          requestId: ownerB.requestId,
          url: `${IN_PROC_BASE_URL}/pe/homes`,
        });
        expect(clientHomesA.homeIds).not.toEqual(clientHomesB.homeIds);

        // `/pe/mcp` sits strictly outside the inner door: calling it through `door.fetch` throws TypeError.
        expect(yield* expectTypeError(() => doorA.fetch(ownerA)("/pe/mcp"))).toMatch(
          /^TypeError: \/pe\/mcp is the outer MCP door/,
        );
        expect(
          yield* expectTypeError(() => doorB.fetch(ownerB)("/pe/mcp/session", { method: "POST" })),
        ).toMatch(/^TypeError: \/pe\/mcp is the outer MCP door/);

        // Outer `/pe/mcp` handlers dispatch into each host's `door.client(id)` with per-request fiber identity.
        const mountOuterMcp = (door: typeof doorA) => {
          const web = HttpRouter.toWebHandler(
            HttpRouter.add(
              "POST",
              "/pe/mcp",
              Effect.gen(function* () {
                const callerId = yield* RequestIdentity;
                const inner = yield* Effect.promise(() =>
                  door.client(callerId).response("homes.get", { params: undefined, query: {} }),
                );
                return HttpServerResponse.jsonUnsafe({
                  status: inner.status,
                  body: yield* responseJson(inner),
                });
              }),
            ),
            { disableLogger: true },
          );
          return web;
        };

        const mcpA = mountOuterMcp(doorA);
        const mcpB = mountOuterMcp(doorB);
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => Promise.all([mcpA.dispose(), mcpB.dispose()])),
        );

        const peaA = yield* identifyOn(a, agentPrincipal("owner", "th-mcp", "tu-a"), "local");
        const peaB = yield* identifyOn(b, agentPrincipal("owner", "th-mcp", "tu-b"), "local");
        const callMcp = (
          mcp: ReturnType<typeof mountOuterMcp>,
          id: RequestIdentityValue,
        ): Promise<Response> =>
          (
            mcp.handler as (
              req: Request,
              ctx: Context.Context<RequestIdentity>,
            ) => Promise<Response>
          )(
            new Request("http://shell.invalid/pe/mcp", { method: "POST" }),
            Context.make(RequestIdentity, id),
          );

        const [mcpResA, mcpResB] = yield* Effect.all(
          [
            Effect.promise(() => callMcp(mcpA, peaA)).pipe(Effect.flatMap(responseJson)),
            Effect.promise(() => callMcp(mcpB, peaB)).pipe(Effect.flatMap(responseJson)),
          ],
          { concurrency: "unbounded" },
        );
        expect(mcpResA).toMatchObject({
          status: 200,
          body: { host: "s1-host-a", requestId: peaA.requestId, caller: peaA.caller },
        });
        expect(mcpResB).toMatchObject({
          status: 200,
          body: { host: "s1-host-b", requestId: peaB.requestId, caller: peaB.caller },
        });

        // Baseline summary reads via HTTP before emitting live events on Host A.
        const readSummary = (door: typeof doorA, id: RequestIdentityValue, homeId: string) =>
          Effect.promise(() =>
            door.fetch(id)(`/pe/summary?homeId=${encodeURIComponent(homeId)}`),
          ).pipe(
            Effect.flatMap(responseJson),
            Effect.map(
              (payload) =>
                payload as {
                  readonly host: string;
                  readonly answer: {
                    readonly seq: number;
                    readonly value: Record<string, unknown>;
                  };
                },
            ),
          );

        const beforeA = yield* readSummary(doorA, ownerA, userHomeA.homeId);
        const beforeB = yield* readSummary(doorB, ownerB, userHomeB.homeId);
        expect(beforeA.answer.value).toEqual({
          titles: ["AlphaTower.rvt@r1"],
          workRevision: 1,
          workDoc: { marker: "only-on-A" },
          settings: null,
        });
        expect(beforeB.answer.value).toEqual({
          titles: ["BetaClinic.rvt@r1"],
          workRevision: 1,
          workDoc: { marker: "only-on-B" },
          settings: null,
        });

        // Subscribe to `RevitFleet.events` on BOTH hosts and drain their initial roster frames.
        const eventsA = yield* Queue.unbounded<FleetEvent>();
        const eventsB = yield* Queue.unbounded<FleetEvent>();
        yield* Context.get(a.ctx, RevitFleet).events.pipe(
          Stream.runForEach((ev) => Queue.offer(eventsA, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* Context.get(b.ctx, RevitFleet).events.pipe(
          Stream.runForEach((ev) => Queue.offer(eventsB, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* Queue.take(eventsA);
        yield* Queue.take(eventsB);

        // Start a gated read on Host A, then emit Revit + ContentStore events ONLY on Host A.
        const gatedFiberA = yield* Effect.forkChild(
          Context.get(a.ctx, ReadDoor)
            .value({ read: "gate3.gated-settings", args: { homeId: userHomeA.homeId } })
            .pipe(Effect.provideService(RequestIdentity, ownerA)),
        );
        yield* Deferred.await(gatedStartedA);

        yield* a.controls.revit.pushEvent(
          SESSION,
          sseSnapshot(1, 2, { title: "AlphaTower.rvt", event: "DocumentChanged" }),
        );
        yield* Context.get(a.ctx, ContentStore)
          .write(
            { tier: "user", homeId: userHomeA.homeId, relPath: "Settings/ui.json" },
            encoder.encode('{"theme":"dark"}'),
            { priorSha256: null },
          )
          .pipe(Effect.orDie);

        // Wait until Host A's Fleet emits `document-changed` and FactClock processes both feeds.
        let sawDocChangedA = false;
        for (let i = 0; i < 16 && !sawDocChangedA; i++) {
          const ev = yield* Queue.take(eventsA);
          if (ev.type === "document-changed" && ev.document.changeRevision === 2) {
            sawDocChangedA = true;
          }
        }
        expect(sawDocChangedA).toBe(true);
        for (let i = 0; i < 40; i++) yield* Effect.yieldNow;

        // Release Host A's gated read -> FactClock drift forces a 2nd evaluation with the new content!
        yield* Deferred.succeed(gatedReleaseA, undefined);
        const gatedAnswerA = yield* Fiber.join(gatedFiberA);
        expect(gatedEvaluationsA).toBe(2);
        expect(gatedAnswerA.value).toEqual({ eval: 2, text: '{"theme":"dark"}' });

        // Host A's read seq & values advanced; Host B's events queue and read seq remain untouched!
        const afterA = yield* readSummary(doorA, ownerA, userHomeA.homeId);
        const afterB = yield* readSummary(doorB, ownerB, userHomeB.homeId);
        expect(afterA.answer.seq).toBeGreaterThan(beforeA.answer.seq);
        expect(afterA.answer.value).toEqual({
          titles: ["AlphaTower.rvt@r2"],
          workRevision: 1,
          workDoc: { marker: "only-on-A" },
          settings: '{"theme":"dark"}',
        });
        expect(afterB.answer.seq).toBe(beforeB.answer.seq);
        expect(afterB.answer.value).toEqual(beforeB.answer.value);
        expect(yield* Queue.size(eventsB)).toBe(0);
      }),
  );

  /* ── Scenario 2 ──────────────────────────────────────────────────────────────────────────── */

  effectTest(
    "Scenario 2: Two-guard held actions (synchronize & discard — ADR 0038 / ADR 0052) leave Host A untouched while Host B succeeds",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts({ name: "s2-host-a" }, { name: "s2-host-b" });
        yield* Effect.all([openDocument(a, 2101), openDocument(b, 2102)]);

        const writerA = yield* mintWriter(a, yield* identifyOn(a, OWNER));
        const writerB = yield* mintWriter(b, yield* identifyOn(b, OWNER));

        const makeHeldCommand = (kind: HeldActionKind) => {
          let runCalls = 0;
          const command: Command<{ readonly rid: string }, { readonly rid: string }> = {
            key: `doc.${kind}`,
            bind: (input) =>
              Effect.succeed({
                prepared: input,
                claims: [],
                consumes: [],
                footprint: [],
                target: { kind: "document", key: DOC, fence: FENCE },
                held: { kind, message: `Person must explicitly confirm ${kind}.` },
              }),
            run: (prepared, step) =>
              Effect.gen(function* () {
                runCalls += 1;
                const sent = yield* step.native({
                  key: `doc.${kind}.op`,
                  sessionId: SESSION,
                  body: {},
                  target: { key: DOC, fence: FENCE },
                  requestId: prepared.rid,
                });
                return { result: sent.outcome };
              }),
          };
          return { command, getRunCalls: () => runCalls };
        };

        let hostBRunCalls = 0;
        const normalCommand: Command<{ readonly rid: string }, { readonly rid: string }> = {
          key: "ducts.size",
          bind: (input) =>
            Effect.succeed({
              prepared: input,
              claims: [],
              consumes: [],
              footprint: [],
              target: { kind: "document", key: DOC, fence: FENCE },
            }),
          run: (prepared, step) =>
            Effect.gen(function* () {
              hostBRunCalls += 1;
              const sent = yield* step.native({
                key: "ducts.size.op",
                sessionId: SESSION,
                body: { ok: true },
                target: { key: DOC, fence: FENCE },
                requestId: prepared.rid,
              });
              if (sent.outcome.kind !== "succeeded") {
                return yield* new Refused({
                  problem: "test.failed",
                  status: 500,
                  message: "expected success",
                });
              }
              return { result: sent.outcome.result };
            }),
        };

        const syncCmd = makeHeldCommand("synchronize");
        const discardCmd = makeHeldCommand("discard");

        const [syncRefused, discardRefused, hostBReceipt] = yield* Effect.all(
          [
            refusalOf(
              executeCommand(a, syncCmd.command, { rid: "held-sync-1" }, writerA, {
                id: "cmd-held-sync",
              }),
            ),
            refusalOf(
              executeCommand(a, discardCmd.command, { rid: "held-discard-1" }, writerA, {
                id: "cmd-held-discard",
              }),
            ),
            executeCommand(b, normalCommand, { rid: "normal-b-1" }, writerB, {
              id: "cmd-normal-b",
            }),
          ],
          { concurrency: "unbounded" },
        );

        // Both held acts on Host A refuse 409 action.held with ZERO DB rows, ZERO runs, ZERO wire exchanges.
        expect(syncRefused).toMatchObject({ status: 409, problem: "action.held" });
        expect(syncRefused.message).toContain("synchronize");
        expect(discardRefused).toMatchObject({ status: 409, problem: "action.held" });
        expect(discardRefused.message).toContain("discard");
        expect(syncCmd.getRunCalls()).toBe(0);
        expect(discardCmd.getRunCalls()).toBe(0);
        expect(yield* countTable(a, peDbSchema.command)).toBe(0);
        expect(yield* countTable(a, peDbSchema.opAttempt)).toBe(0);
        expect(a.exchanges).toEqual([]);
        expect(a.controls.revit.executionCount(SESSION, "held-sync-1")).toBe(0);
        expect(a.controls.revit.executionCount(SESSION, "held-discard-1")).toBe(0);

        // Meanwhile Host B's normal command succeeded cleanly.
        expect(hostBReceipt).toMatchObject({
          id: "cmd-normal-b",
          state: "succeeded",
          result: { echoedKey: "ducts.size.op" },
        });
        expect(hostBRunCalls).toBe(1);
        expect(yield* countTable(b, peDbSchema.command)).toBe(1);
        expect(yield* countTable(b, peDbSchema.opAttempt)).toBe(1);
        expect(b.controls.revit.executionCount(SESSION, "normal-b-1")).toBe(1);
      }),
  );

  /* ── Scenario 3 ──────────────────────────────────────────────────────────────────────────── */

  effectTest(
    "Scenario 3: Single-use receipt burn is strictly enforced per host with zero cross-host bleed",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts({ name: "s3-host-a" }, { name: "s3-host-b" });
        yield* Effect.all([openDocument(a, 3101), openDocument(b, 3102)]);

        const writerA = yield* mintWriter(a, yield* identifyOn(a, OWNER));
        const writerB = yield* mintWriter(b, yield* identifyOn(b, OWNER));

        const receiptClaim: Claim = { kind: "receipt", id: "rcpt-plan-1" };

        const makeApplyCommand = () => {
          let runCalls = 0;
          const command: Command<
            { readonly rid: string; readonly claim: Claim },
            { readonly rid: string }
          > = {
            key: "plan.apply",
            bind: (input) =>
              Effect.succeed({
                prepared: { rid: input.rid },
                claims: [input.claim],
                consumes: [],
                footprint: [],
                target: { kind: "document", key: DOC, fence: FENCE },
              }),
            run: (prepared, step) =>
              Effect.gen(function* () {
                runCalls += 1;
                const sent = yield* step.native({
                  key: "plan.apply.op",
                  sessionId: SESSION,
                  body: { rid: prepared.rid },
                  target: { key: DOC, fence: FENCE },
                  requestId: prepared.rid,
                });
                if (sent.outcome.kind !== "succeeded") {
                  return yield* new Refused({
                    problem: "plan.failed",
                    status: 500,
                    message: "step failed",
                  });
                }
                return { result: sent.outcome.result };
              }),
          };
          return { command, getRunCalls: () => runCalls };
        };

        const applyA = makeApplyCommand();
        const applyB = makeApplyCommand();

        // 1. Host A applies `rcpt-plan-1` -> succeeds.
        const firstA = yield* executeCommand(
          a,
          applyA.command,
          { rid: "step-a-1", claim: receiptClaim },
          writerA,
          { id: "apply-a-1" },
        );
        expect(firstA.state).toBe("succeeded");
        expect(applyA.getRunCalls()).toBe(1);
        expect(a.controls.revit.executionCount(SESSION, "step-a-1")).toBe(1);

        // 2. Second apply of the SAME receipt on Host A -> refused 409 action.receipt-consumed, zero Revit send.
        const exchangesBeforeSecondA = a.exchanges.length;
        const secondA = yield* refusalOf(
          executeCommand(a, applyA.command, { rid: "step-a-2", claim: receiptClaim }, writerA, {
            id: "apply-a-2",
          }),
        );
        expect(secondA).toMatchObject({ status: 409, problem: "action.receipt-consumed" });
        expect(secondA.message).toContain("apply-a-1");
        expect(applyA.getRunCalls()).toBe(1);
        expect(a.exchanges.length).toBe(exchangesBeforeSecondA);
        expect(a.controls.revit.executionCount(SESSION, "step-a-2")).toBe(0);
        expect(yield* countTable(a, peDbSchema.command)).toBe(1);

        // 3. Host B applies the EXACT SAME receipt ID `rcpt-plan-1` -> succeeds cleanly!
        const firstB = yield* executeCommand(
          b,
          applyB.command,
          { rid: "step-b-1", claim: receiptClaim },
          writerB,
          { id: "apply-b-1" },
        );
        expect(firstB.state).toBe("succeeded");
        expect(applyB.getRunCalls()).toBe(1);
        expect(b.controls.revit.executionCount(SESSION, "step-b-1")).toBe(1);

        // 4. Host B's second apply of `rcpt-plan-1` -> refused 409 action.receipt-consumed, zero Revit send.
        const exchangesBeforeSecondB = b.exchanges.length;
        const secondB = yield* refusalOf(
          executeCommand(b, applyB.command, { rid: "step-b-2", claim: receiptClaim }, writerB, {
            id: "apply-b-2",
          }),
        );
        expect(secondB).toMatchObject({ status: 409, problem: "action.receipt-consumed" });
        expect(secondB.message).toContain("apply-b-1");
        expect(applyB.getRunCalls()).toBe(1);
        expect(b.exchanges.length).toBe(exchangesBeforeSecondB);
        expect(b.controls.revit.executionCount(SESSION, "step-b-2")).toBe(0);
        expect(yield* countTable(b, peDbSchema.command)).toBe(1);
      }),
  );

  /* ── Scenario 4 ──────────────────────────────────────────────────────────────────────────── */

  effectTest(
    "Scenario 4: Mid-write RevitTransport disconnect + GET /op/:id recovery (Cases A & B) while Host B runs unaffected",
    () =>
      Effect.gen(function* () {
        // Track per-request POST/GET counts and drive deterministic transport faults on Host A.
        const countsA = {
          caseAPosts: 0,
          caseAGets: 0,
          caseB1Posts: 0,
          caseB1Gets: 0,
          caseB2Posts: 0,
          caseB2Gets: 0,
        };
        let caseB1SessionPresent = true;
        let caseB1RecoveredOnRevit = false;
        let caseB2IncarnationSwapped = false;
        let caseB2LateTerminalReady = false;

        const baseSessionA = makeSession(SESSION, 4101);
        const swappedSessionA = makeSession(SESSION, 4101, {
          process: { ...baseSessionA.process, instanceId: "inst-sess-1-restarted" },
        });

        const { a, b } = yield* bootTwoHosts(
          {
            name: "s4-host-a",
            wrapTransport: (base) =>
              Effect.succeed(
                RevitTransport.of({
                  roster: base.roster.pipe(
                    Stream.map((r): RevitRoster => {
                      if (!caseB1SessionPresent) {
                        return { sessions: [], complete: true };
                      }
                      if (caseB2IncarnationSwapped) {
                        return {
                          sessions: r.sessions.map((s) =>
                            s.sessionId === SESSION ? swappedSessionA : s,
                          ),
                          complete: r.complete,
                        };
                      }
                      return r;
                    }),
                  ),
                  events: base.events,
                  exchange: (sessionId, request) =>
                    Effect.gen(function* () {
                      if (request.method === "POST" && request.path === "/op/run") {
                        const parsed = JSON.parse(request.body ?? "{}") as {
                          readonly requestId?: string;
                          readonly key?: string;
                        };
                        const rid = parsed.requestId ?? "";

                        // Case A: 1st POST hits TransportLost(uncertain), GET returns op.unknown-request
                        // on unchanged incarnation -> Fleet re-posts ONCE and succeeds!
                        if (rid === "rec-case-a") {
                          countsA.caseAPosts += 1;
                          if (countsA.caseAPosts === 1) {
                            return yield* new TransportLost({ sessionId, sent: "uncertain" });
                          }
                          return jsonWire(200, {
                            requestId: rid,
                            key: parsed.key ?? "write.op",
                            verdict: "ok",
                            result: { caseA: "reposted-once-ok" },
                          });
                        }

                        // Case B1: POST hits TransportLost(uncertain) AFTER Revit admitted it AND session
                        // vanishes during recovery -> stays honest unknown, then reconcile settles via GET!
                        if (rid === "rec-case-b1") {
                          countsA.caseB1Posts += 1;
                          caseB1RecoveredOnRevit = true;
                          caseB1SessionPresent = false;
                          return yield* new TransportLost({ sessionId, sent: "uncertain" });
                        }

                        // Case B2: POST hits TransportLost(uncertain) AND bridge incarnation changes before
                        // GET returns op.unknown-request -> stays honest unknown (never re-posted!), then
                        // once GET later reports terminal succeeded, reconcile settles WITHOUT re-posting!
                        if (rid === "rec-case-b2") {
                          countsA.caseB2Posts += 1;
                          caseB2IncarnationSwapped = true;
                          return yield* new TransportLost({ sessionId, sent: "uncertain" });
                        }
                      }

                      if (request.method === "GET" && request.path === "/op/rec-case-a") {
                        countsA.caseAGets += 1;
                        return jsonWire(404, {
                          requestId: "rec-case-a",
                          verdict: "refused",
                          code: "op.unknown-request",
                        });
                      }

                      if (request.method === "GET" && request.path === "/op/rec-case-b1") {
                        countsA.caseB1Gets += 1;
                        if (!caseB1SessionPresent) {
                          return yield* new TransportLost({ sessionId, sent: "not-sent" });
                        }
                        return jsonWire(200, {
                          requestId: "rec-case-b1",
                          key: "write.b1.op",
                          verdict: caseB1RecoveredOnRevit ? "ok" : "running",
                          result: { caseB1: "settled-after-reconnect" },
                        });
                      }

                      if (request.method === "GET" && request.path === "/op/rec-case-b2") {
                        countsA.caseB2Gets += 1;
                        if (!caseB2LateTerminalReady) {
                          return jsonWire(404, {
                            requestId: "rec-case-b2",
                            verdict: "refused",
                            code: "op.unknown-request",
                          });
                        }
                        return jsonWire(200, {
                          requestId: "rec-case-b2",
                          key: "write.b2.op",
                          verdict: "ok",
                          result: { caseB2: "settled-without-repost" },
                        });
                      }

                      return yield* base.exchange(sessionId, request);
                    }),
                }),
              ),
          },
          { name: "s4-host-b" },
        );

        // Open documents on both Host A and Host B.
        yield* a.controls.revit.addSession(baseSessionA);
        yield* settle(
          Effect.map(Context.get(a.ctx, RevitFleet).roster, (r) => r.documents.length === 1),
          a.controls.revit.pushEvent(SESSION, sseSnapshot(0, 1)),
        );
        yield* openDocument(b, 4202);

        const writerA = yield* mintWriter(a, yield* identifyOn(a, OWNER));
        const writerB = yield* mintWriter(b, yield* identifyOn(b, OWNER));

        // Seed Work on Host A so Case B1 also proves retirement waits until confirmed recovery.
        yield* Context.get(a.ctx, WorkWrite).put(
          FAMILIES_WORK,
          { doc: { cells: { a: 1, b: 2 } }, expectedRevision: 0 },
          writerA,
        );

        const makeWriteCommand = (key: string, options: { readonly retire?: boolean } = {}) =>
          defineWorkWrite<
            { readonly rid: string },
            { readonly rid: string; readonly tokens: ReadonlyArray<ConfirmationToken> }
          >(
            { key },
            {
              bind: (input, { mintConfirmation }) =>
                Effect.gen(function* () {
                  const tokens = [];
                  if (options.retire) {
                    const { doc, revision } = yield* (yield* WorkRead).get(FAMILIES_WORK);
                    for (const name of ["a", "b"]) {
                      const path = ["cells", name];
                      tokens.push(
                        mintConfirmation({
                          work: FAMILIES_WORK,
                          consumedAt: revision,
                          path,
                          valueHash: valueHashOf(valueAt(doc, path)),
                          stepId: input.rid,
                        }),
                      );
                    }
                  }
                  return {
                    prepared: { rid: input.rid, tokens },
                    claims: [],
                    consumes: [],
                    footprint: [],
                    target: { kind: "document", key: DOC, fence: FENCE },
                  };
                }),
              run: (prepared, step) =>
                Effect.gen(function* () {
                  const sent = yield* step.native({
                    key: `${key}.op`,
                    sessionId: SESSION,
                    body: { rid: prepared.rid },
                    target: { key: DOC, fence: FENCE },
                    requestId: prepared.rid,
                  });
                  const confirmedTokens = prepared.tokens.map((token) => ({
                    token,
                    evidence: { kind: "op-attempt" as const, stepId: sent.stepId },
                  }));
                  // An uncertain attempt can be confirmed only if reconcile records its success.
                  if (sent.outcome.kind === "unknown") return { confirmedTokens };
                  if (sent.outcome.kind !== "succeeded") {
                    return yield* new Refused({
                      problem: `step.${sent.outcome.kind}`,
                      status: 500,
                      message: "step failed",
                    });
                  }
                  return { result: sent.outcome.result, confirmedTokens };
                }),
            },
          );

        const cmdCaseA = makeWriteCommand("write.a");
        const cmdCaseB1 = makeWriteCommand("write.b1", { retire: true });
        const cmdCaseB2 = makeWriteCommand("write.b2");
        const cmdHostB = makeWriteCommand("write.healthy-b");

        // Run Host A Case A concurrently with a healthy command on Host B.
        const [resA, resHealthyB1] = yield* Effect.all(
          [
            executeCommand(a, cmdCaseA, { rid: "rec-case-a" }, writerA, { id: "cmd-rec-a" }),
            executeCommand(b, cmdHostB, { rid: "healthy-b-1" }, writerB, { id: "cmd-healthy-b-1" }),
          ],
          { concurrency: "unbounded" },
        );

        // Case A proved: unchanged incarnation + op.unknown-request -> Fleet re-posted ONCE and succeeded!
        expect(resA).toMatchObject({
          id: "cmd-rec-a",
          state: "succeeded",
          result: { caseA: "reposted-once-ok" },
        });
        expect(countsA.caseAPosts).toBe(2);
        expect(countsA.caseAGets).toBe(1);
        const [attemptA] = yield* attemptRows(a, "cmd-rec-a");
        expect(attemptA).toMatchObject({ state: "succeeded" });
        expect(attemptA!.evidenceSha).toMatch(/^[0-9a-f]{64}$/);
        expect(resHealthyB1).toMatchObject({
          id: "cmd-healthy-b-1",
          state: "succeeded",
          result: { echoedKey: "write.healthy-b.op" },
        });

        // Case B1: session disappears during recovery while Host B runs a second healthy command concurrently.
        const [parkedB1, resHealthyB2] = yield* Effect.all(
          [
            executeCommand(a, cmdCaseB1, { rid: "rec-case-b1" }, writerA, { id: "cmd-rec-b1" }),
            executeCommand(b, cmdHostB, { rid: "healthy-b-2" }, writerB, { id: "cmd-healthy-b-2" }),
          ],
          { concurrency: "unbounded" },
        );

        // ADR 0050: sticky dispatch stamp, honest `unknown`, NEVER `notDispatched`, zero re-post, zero premature retirement.
        expect(parkedB1).toMatchObject({ state: "unknown", retirements: "undecided" });
        expect(parkedB1).not.toHaveProperty("notDispatched");
        expect(parkedB1.steps[0]).toMatchObject({ state: "unknown" });
        expect(parkedB1.steps[0]).not.toHaveProperty("notDispatched");
        expect(countsA.caseB1Posts).toBe(1);
        const [openAttemptB1] = yield* attemptRows(a, "cmd-rec-b1");
        expect(openAttemptB1).toMatchObject({ state: "open", evidenceSha: null });
        expect(openAttemptB1!.dispatchedMs).not.toBeNull();
        expect(yield* workDocOf(a, FAMILIES_WORK)).toEqual({ cells: { a: 1, b: 2 } });
        expect(resHealthyB2.state).toBe("succeeded");

        // Reconciling while session is still gone leaves it honest `unknown` (still never `notDispatched`).
        const journalA = Context.get(a.ctx, ActionJournal);
        yield* journalA.reconcile();
        expect((yield* attemptRows(a, "cmd-rec-b1"))[0]).toMatchObject({ state: "open" });
        expect(countsA.caseB1Posts).toBe(1);

        // Session returns -> `reconcile()` settles via `GET /op/rec-case-b1` WITHOUT re-posting `POST /op/run`!
        caseB1SessionPresent = true;
        yield* journalA.reconcile();
        const settledB1 = yield* journalA.wait("cmd-rec-b1");
        expect(settledB1).toMatchObject({
          id: "cmd-rec-b1",
          state: "succeeded",
          result: { caseB1: "settled-after-reconnect" },
        });
        expect(countsA.caseB1Posts).toBe(1);
        expect(countsA.caseB1Gets).toBeGreaterThanOrEqual(2);
        const [doneAttemptB1] = yield* attemptRows(a, "cmd-rec-b1");
        expect(doneAttemptB1).toMatchObject({ state: "succeeded" });
        expect(doneAttemptB1!.evidenceSha).toMatch(/^[0-9a-f]{64}$/);
        expect(yield* workDocOf(a, FAMILIES_WORK)).toEqual({ cells: {} });

        // Case B2: changed bridge incarnation + `op.unknown-request` -> NEVER re-posts (`caseB2Posts === 1`),
        // stays honest `unknown`, then settles via `reconcile()` once GET reports terminal `succeeded`!
        const parkedB2 = yield* executeCommand(a, cmdCaseB2, { rid: "rec-case-b2" }, writerA, {
          id: "cmd-rec-b2",
        });
        expect(parkedB2.state).toBe("unknown");
        expect(parkedB2).not.toHaveProperty("notDispatched");
        expect(parkedB2.steps[0]).toMatchObject({ state: "unknown" });
        expect(parkedB2.steps[0]).not.toHaveProperty("notDispatched");
        expect(countsA.caseB2Posts).toBe(1);
        expect(countsA.caseB2Gets).toBeGreaterThanOrEqual(1);
        const [openAttemptB2] = yield* attemptRows(a, "cmd-rec-b2");
        expect(openAttemptB2).toMatchObject({ state: "open", evidenceSha: null });
        expect(openAttemptB2!.dispatchedMs).not.toBeNull();

        caseB2LateTerminalReady = true;
        yield* journalA.reconcile();
        const settledB2 = yield* journalA.wait("cmd-rec-b2");
        expect(settledB2).toMatchObject({
          id: "cmd-rec-b2",
          state: "succeeded",
          result: { caseB2: "settled-without-repost" },
        });
        expect(countsA.caseB2Posts).toBe(1);
        const [doneAttemptB2] = yield* attemptRows(a, "cmd-rec-b2");
        expect(doneAttemptB2).toMatchObject({ state: "succeeded" });
        expect(doneAttemptB2!.evidenceSha).toMatch(/^[0-9a-f]{64}$/);
      }),
  );

  /* ── Scenario 5 ──────────────────────────────────────────────────────────────────────────── */

  effectTest(
    "Scenario 5: A -> B -> A home_write.seq undo on Host A + independent Host B + SQL CHECK rejecting OS paths on both",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts({ name: "s5-host-a" }, { name: "s5-host-b" });
        const homesA = Context.get(a.ctx, HomesService);
        const homesB = Context.get(b.ctx, HomesService);
        const writerA = yield* mintWriter(a, yield* identifyOn(a, OWNER));
        const writerB = yield* mintWriter(b, yield* identifyOn(b, OWNER));

        const userA = yield* userHomeOf(a);
        const userB = yield* userHomeOf(b);
        expect(userA.homeId).not.toBe(userB.homeId);

        const relPath = "Settings/fans.json";
        const addrA: ContentAddress = { tier: "user", homeId: userA.homeId, relPath };
        const addrB: ContentAddress = { tier: "user", homeId: userB.homeId, relPath };

        // Host A: "alpha" (seq 1) -> "beta" (seq 2) -> "alpha" (seq 3).
        const [a1] = yield* homesA.apply([homeEdit(addrA, "alpha", null)], writerA);
        const [a2] = yield* homesA.apply([homeEdit(addrA, "beta", "alpha")], writerA);
        const [a3] = yield* homesA.apply([homeEdit(addrA, "alpha", "beta")], writerA);
        expect([a1!.seq, a2!.seq, a3!.seq]).toEqual([1, 2, 3]);

        // Host B: independent content & seq history at the same logical relPath.
        const [b1] = yield* homesB.apply([homeEdit(addrB, "host-b-v1", null)], writerB);
        const [b2] = yield* homesB.apply([homeEdit(addrB, "host-b-v2", "host-b-v1")], writerB);
        expect([b1!.seq, b2!.seq]).toEqual([1, 2]);

        // Undo keys on `home_write.seq`, never on content hash: undoing seq 1 or seq 2 refuses 409 home.conflict
        // even though current bytes equal seq 1's "alpha"!
        expect(yield* refusalOf(homesA.undo(1, writerA))).toMatchObject({
          status: 409,
          problem: "home.conflict",
        });
        expect(yield* refusalOf(homesA.undo(2, writerA))).toMatchObject({
          status: 409,
          problem: "home.conflict",
        });

        // Undo seq 3 on Host A -> restores "beta" cleanly as seq 4!
        const undoA3 = yield* homesA.undo(3, writerA);
        expect(undoA3).toMatchObject({
          seq: 4,
          sha256: sha256Hex("beta"),
          priorSha256: sha256Hex("alpha"),
          undoneBySeq: null,
        });
        expect(yield* readHomeText(a, addrA)).toBe("beta");
        expect((yield* homesA.history(addrA)).map((w) => [w.seq, w.undoneBySeq])).toEqual([
          [1, null],
          [2, null],
          [3, 4],
          [4, null],
        ]);

        // Host B's same logical relPath is completely untouched.
        expect(yield* readHomeText(b, addrB)).toBe("host-b-v2");
        expect((yield* homesB.history(addrB)).map((w) => [w.seq, w.undoneBySeq])).toEqual([
          [1, null],
          [2, null],
        ]);
        // Host A's homeId is unknown on Host B.
        expect(
          Exit.isFailure(yield* Effect.exit(Context.get(b.ctx, ContentStore).read(addrA))),
        ).toBe(true);

        // SQLite CHECK constraint on `home_write` rejects OS paths on BOTH Host A and Host B!
        const badRelPaths = [
          "C:\\Users\\pe\\fans.json",
          "G:\\Shared\\fans.json",
          "foo\\bar",
          "/etc/passwd",
          "../escape",
        ];
        const badHomeIds = ["C:\\Users\\pe", "G:\\Shared", "foo\\bar", "/home/pe"];

        for (const host of [a, b]) {
          const auth = Context.get(host.ctx, AuthorityDb);
          const beforeRows = yield* countTable(host, peDbSchema.homeWrite);

          for (const badRelPath of badRelPaths) {
            const err = yield* auth
              .tx("check-bad-relpath", (tx) =>
                tx
                  .insert(homeWrite)
                  .values({
                    tier: "user",
                    homeId: "home_valid",
                    relPath: badRelPath,
                    sha256: null,
                    priorSha256: null,
                    atMs: 0,
                    byJson: "{}",
                    state: "applied",
                  })
                  .returning({ seq: homeWrite.seq })
                  .all(),
              )
              .pipe(Effect.flip);
            expect(err, `${host.name} relPath=${badRelPath}`).toBeInstanceOf(DbError);
            expect(err.code, `${host.name} relPath=${badRelPath}`).toBe("constraint");
          }

          for (const badHomeId of badHomeIds) {
            const err = yield* auth
              .tx("check-bad-homeid", (tx) =>
                tx
                  .insert(homeWrite)
                  .values({
                    tier: "user",
                    homeId: badHomeId,
                    relPath: "Settings/fans.json",
                    sha256: null,
                    priorSha256: null,
                    atMs: 0,
                    byJson: "{}",
                    state: "applied",
                  })
                  .returning({ seq: homeWrite.seq })
                  .all(),
              )
              .pipe(Effect.flip);
            expect(err, `${host.name} homeId=${badHomeId}`).toBeInstanceOf(DbError);
            expect(err.code, `${host.name} homeId=${badHomeId}`).toBe("constraint");
          }

          expect(yield* countTable(host, peDbSchema.homeWrite)).toBe(beforeRows);
        }
      }),
  );

  /* ── Scenario 6 ──────────────────────────────────────────────────────────────────────────── */

  effectTest(
    "Scenario 6: Paired-client readOnly refusal (P-021) + guest refusal + agent downgrade + via non-escalation + concurrent HTTP isolation",
    () =>
      Effect.gen(function* () {
        const makeWorkProbeRead = () =>
          defineRead({
            key: "gate3.work-probe",
            input: z.object({}),
            run: () =>
              Effect.gen(function* () {
                const w = yield* (yield* WorkRead).get(FAMILIES_WORK);
                const docs = yield* (yield* RevitRead).documents;
                return { revision: w.revision, doc: w.doc, docs: docs.length };
              }),
          });

        const { a, b } = yield* bootTwoHosts(
          { name: "s6-host-a", core: { reads: [makeWorkProbeRead()] } },
          { name: "s6-host-b", core: { reads: [makeWorkProbeRead()] } },
        );
        yield* Effect.all([openDocument(a, 6101), openDocument(b, 6102)]);

        // 1. Paired client (`role: "client"`, `via: "tailnet"`): readOnly=true, ReadDoor succeeds, all writes refuse 403 auth.read-only.
        const clientIdA = yield* identifyOn(a, CLIENT, "tailnet");
        expect(clientIdA).toMatchObject({
          readOnly: true,
          caller: { kind: "human", via: "tailnet", login: "bob", device: "ipad" },
        });
        const clientReadA = yield* Context.get(a.ctx, ReadDoor)
          .value({ read: "gate3.work-probe", args: {} })
          .pipe(Effect.provideService(RequestIdentity, clientIdA));
        expect(clientReadA.value).toEqual({ revision: 0, doc: null, docs: 1 });

        const userHomeA = yield* userHomeOf(a);
        const addrA: ContentAddress = {
          tier: "user",
          homeId: userHomeA.homeId,
          relPath: "Settings/auth-check.json",
        };
        const noopCommand: Command<{ readonly rid: string }, { readonly rid: string }> = {
          key: "auth.write",
          bind: (input) =>
            Effect.succeed({
              prepared: input,
              claims: [],
              consumes: [],
              footprint: [],
              target: { kind: "document", key: DOC, fence: FENCE },
            }),
          run: (prepared, step) =>
            step
              .native({
                key: "auth.write.op",
                sessionId: SESSION,
                body: {},
                target: { key: DOC, fence: FENCE },
                requestId: prepared.rid,
              })
              .pipe(Effect.map((d) => ({ result: d.outcome }))),
        };

        // `writer(clientIdA)` refuses before touching ActionJournal, WorkWrite, or HomesService.
        expect(
          yield* refusalOf(
            mintWriter(a, clientIdA).pipe(
              Effect.flatMap((by) =>
                executeCommand(a, noopCommand, { rid: "client-blocked" }, by, {
                  id: "cmd-client-blocked",
                }),
              ),
            ),
          ),
        ).toMatchObject({ status: 403, problem: "auth.read-only" });
        expect(
          yield* refusalOf(
            mintWriter(a, clientIdA).pipe(
              Effect.flatMap((by) =>
                Context.get(a.ctx, WorkWrite).put(
                  FAMILIES_WORK,
                  { doc: { bad: true }, expectedRevision: 0 },
                  by,
                ),
              ),
            ),
          ),
        ).toMatchObject({ status: 403, problem: "auth.read-only" });
        expect(
          yield* refusalOf(
            mintWriter(a, clientIdA).pipe(
              Effect.flatMap((by) =>
                Context.get(a.ctx, HomesService).apply([homeEdit(addrA, "bad", null)], by),
              ),
            ),
          ),
        ).toMatchObject({ status: 403, problem: "auth.read-only" });

        expect(yield* countTable(a, peDbSchema.command)).toBe(0);
        expect(yield* readHomeText(a, addrA)).toBeNull();
        expect(yield* workDocOf(a, FAMILIES_WORK)).toBeNull();

        // 2. Guest refusals: both person guest and agent guest -> 403 auth.guest.
        expect(yield* refusalOf(identifyOn(a, GUEST, "tailnet"))).toMatchObject({
          status: 403,
          problem: "auth.guest",
        });
        expect(
          yield* refusalOf(
            identifyOn(a, agentPrincipal("guest", "th-guest", "tu-guest"), "tailnet"),
          ),
        ).toMatchObject({ status: 403, problem: "auth.guest" });

        // 3. Agent with non-owner initiator (`client`) -> downgraded to `external-mcp` + `readOnly: true`.
        const downgradedAgentA = yield* identifyOn(
          a,
          agentPrincipal("client", "th-client", "tu-client"),
          "tailnet",
        );
        expect(downgradedAgentA).toMatchObject({
          readOnly: true,
          caller: {
            kind: "external-mcp",
            context: "t3:client:th-client:tu-client",
            label: "t3-client",
          },
        });
        expect(yield* refusalOf(mintWriter(a, downgradedAgentA))).toMatchObject({
          status: 403,
          problem: "auth.read-only",
        });
        // Confirm no Pea run was opened for that downgraded client agent.
        expect(
          yield* refusalOf(
            Context.get(a.ctx, RunRegistry).assertRunAdmission({
              kind: "pea",
              context: "t3:th-client:tu-client",
              thread: "th-client",
              run: { thread: "th-client", turn: "tu-client" },
            }),
          ),
        ).toMatchObject({ status: 409, problem: "run.closed" });

        // 4. `via` non-escalation: unknown/omitted `via` falls back to `tailnet`, and `via: "local"` never escalates a client to writable.
        const untypedIdentify = identify as (
          v: Verified,
          reqId: string,
          via?: unknown,
        ) => ReturnType<typeof identify>;
        for (const badVia of [undefined, "remote", "LOCAL", "loopback"]) {
          const id = yield* untypedIdentify(OWNER, crypto.randomUUID(), badVia).pipe(
            Effect.provide(a.ctx),
          );
          expect(id.caller).toMatchObject({ kind: "human", via: "tailnet" });
        }
        const localClientA = yield* identifyOn(a, CLIENT, "local");
        expect(localClientA.readOnly).toBe(true);
        expect(yield* refusalOf(mintWriter(a, localClientA))).toMatchObject({
          status: 403,
          problem: "auth.read-only",
        });

        // 5. Owners on BOTH Host A and Host B write cleanly across ActionJournal, WorkWrite, and HomesService.
        const ownerIdA = yield* identifyOn(a, OWNER, "tailnet");
        const ownerIdB = yield* identifyOn(b, OWNER, "tailnet");
        const ownerWriterA = yield* mintWriter(a, ownerIdA);
        const ownerWriterB = yield* mintWriter(b, ownerIdB);
        const userHomeB = yield* userHomeOf(b);
        const addrB: ContentAddress = {
          tier: "user",
          homeId: userHomeB.homeId,
          relPath: "Settings/auth-check.json",
        };

        const [cmdA, cmdB] = yield* Effect.all(
          [
            executeCommand(a, noopCommand, { rid: "owner-ok-a" }, ownerWriterA, { id: "cmd-ok-a" }),
            executeCommand(b, noopCommand, { rid: "owner-ok-b" }, ownerWriterB, { id: "cmd-ok-b" }),
          ],
          { concurrency: "unbounded" },
        );
        expect(cmdA.state).toBe("succeeded");
        expect(cmdB.state).toBe("succeeded");
        yield* Context.get(a.ctx, HomesService).apply(
          [homeEdit(addrA, "owner-a", null)],
          ownerWriterA,
        );
        yield* Context.get(b.ctx, HomesService).apply(
          [homeEdit(addrB, "owner-b", null)],
          ownerWriterB,
        );
        expect(yield* readHomeText(a, addrA)).toBe("owner-a");
        expect(yield* readHomeText(b, addrB)).toBe("owner-b");

        // 6. Concurrent owner + paired-client HTTP requests through `makeInProcDoor` on Host A NEVER bleed identity!
        const arrived = yield* Queue.unbounded<string>();
        const gate = yield* Deferred.make<void>();
        const doorA = yield* makeInProcDoor(
          Layer.mergeAll(
            HttpRouter.add(
              "GET",
              "/pe/whoami",
              Effect.gen(function* () {
                const before = yield* RequestIdentity;
                yield* Queue.offer(arrived, before.requestId);
                yield* Deferred.await(gate);
                const after = yield* RequestIdentity;
                const probe = yield* (yield* ReadDoor).value({
                  read: "gate3.work-probe",
                  args: {},
                });
                return HttpServerResponse.jsonUnsafe({
                  before: before.requestId,
                  after: after.requestId,
                  readOnly: after.readOnly,
                  caller: after.caller,
                  docs: (probe.value as { docs: number }).docs,
                });
              }),
            ),
            HttpRouter.add(
              "POST",
              "/pe/work",
              Effect.gen(function* () {
                const before = yield* RequestIdentity;
                yield* Queue.offer(arrived, `write:${before.requestId}`);
                yield* Deferred.await(gate);
                const by = yield* writerFromContext;
                const saved = yield* (yield* WorkWrite).put(
                  FAMILIES_WORK,
                  { doc: { by: before.requestId }, expectedRevision: 0 },
                  by,
                );
                return HttpServerResponse.jsonUnsafe({
                  requestId: before.requestId,
                  revision: saved.revision,
                });
              }).pipe(
                Effect.catchTag("Refused", (r) =>
                  Effect.succeed(
                    HttpServerResponse.jsonUnsafe({ problem: r.problem }, { status: r.status }),
                  ),
                ),
              ),
            ),
          ),
        ).pipe(Effect.provide(a.ctx));

        const ownerReadFiber = yield* Effect.forkChild(
          Effect.promise(() => doorA.fetch(ownerIdA)("/pe/whoami")).pipe(
            Effect.flatMap(responseJson),
          ),
        );
        const clientReadFiber = yield* Effect.forkChild(
          Effect.promise(() => doorA.fetch(clientIdA)("/pe/whoami")).pipe(
            Effect.flatMap(responseJson),
          ),
        );
        const ownerWriteFiber = yield* Effect.forkChild(
          Effect.promise(() => doorA.fetch(ownerIdA)("/pe/work", { method: "POST" })).pipe(
            Effect.flatMap((res) =>
              Effect.map(responseJson(res), (body) => ({ status: res.status, body })),
            ),
          ),
        );
        const clientWriteFiber = yield* Effect.forkChild(
          Effect.promise(() => doorA.fetch(clientIdA)("/pe/work", { method: "POST" })).pipe(
            Effect.flatMap((res) =>
              Effect.map(responseJson(res), (body) => ({ status: res.status, body })),
            ),
          ),
        );

        // All 4 requests are provably inside their route handlers simultaneously before any may proceed.
        const inFlight = [
          yield* Queue.take(arrived),
          yield* Queue.take(arrived),
          yield* Queue.take(arrived),
          yield* Queue.take(arrived),
        ];
        expect(inFlight.sort()).toEqual(
          [
            ownerIdA.requestId,
            clientIdA.requestId,
            `write:${ownerIdA.requestId}`,
            `write:${clientIdA.requestId}`,
          ].sort(),
        );
        yield* Deferred.succeed(gate, undefined);

        const [ownerReadRes, clientReadRes, ownerWriteRes, clientWriteRes] = yield* Effect.all([
          Fiber.join(ownerReadFiber),
          Fiber.join(clientReadFiber),
          Fiber.join(ownerWriteFiber),
          Fiber.join(clientWriteFiber),
        ]);

        expect(ownerReadRes).toMatchObject({
          before: ownerIdA.requestId,
          after: ownerIdA.requestId,
          readOnly: false,
          docs: 1,
        });
        expect(clientReadRes).toMatchObject({
          before: clientIdA.requestId,
          after: clientIdA.requestId,
          readOnly: true,
          docs: 1,
        });
        expect(ownerWriteRes).toEqual({
          status: 200,
          body: { requestId: ownerIdA.requestId, revision: 1 },
        });
        expect(clientWriteRes).toEqual({
          status: 403,
          body: { problem: "auth.read-only" },
        });
      }),
  );

  /* ── Scenario 7 ──────────────────────────────────────────────────────────────────────────── */

  effectTest(
    "Scenario 7: Live Stop cancellation (P-029 cancel-before-run + P-042 run-level Stop + Work/Homes refusal) on Host A leaves Host B's identical run uninterrupted",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts({ name: "s7-host-a" }, { name: "s7-host-b" });
        yield* Effect.all([openDocument(a, 7101), openDocument(b, 7102)]);

        const ownerWriterA = yield* mintWriter(a, yield* identifyOn(a, OWNER));
        const ownerWriterB = yield* mintWriter(b, yield* identifyOn(b, OWNER));

        // Seed identical Work cells on Host A and Host B.
        yield* Context.get(a.ctx, WorkWrite).put(
          FAMILIES_WORK,
          { doc: { cells: { s1: "pending-1", s2: "pending-2" } }, expectedRevision: 0 },
          ownerWriterA,
        );
        yield* Context.get(b.ctx, WorkWrite).put(
          FAMILIES_WORK,
          { doc: { cells: { s1: "pending-1", s2: "pending-2" } }, expectedRevision: 0 },
          ownerWriterB,
        );

        // Start identical Pea run refs `{ thread: "t-shared", turn: "u-1" }` on BOTH Host A and Host B.
        const sharedPrincipal = agentPrincipal("owner", "t-shared", "u-1");
        const peaIdA = yield* identifyOn(a, sharedPrincipal);
        const peaIdB = yield* identifyOn(b, sharedPrincipal);
        const peaWriterA = yield* mintWriter(a, peaIdA);
        const peaWriterB = yield* mintWriter(b, peaIdB);

        // P-029 cancel-before-run: a turn already marked `stopRequested: true` at verify refuses before any POST /op/run.
        const preStoppedIdA = yield* identifyOn(
          a,
          agentPrincipal("owner", "t-prestopped", "u-0", { stopRequested: true }),
        );
        expect(yield* refusalOf(mintWriter(a, preStoppedIdA))).toMatchObject({
          status: 409,
          problem: "run.stopped",
        });

        // Two-step command that confirms its tokens after both steps succeed, with a pause between steps.
        const makeTwoStepCommand = (
          pause: {
            readonly reached: Deferred.Deferred<void>;
            readonly resume: Deferred.Deferred<void>;
          },
          step2Problems: string[],
        ) =>
          defineWorkWrite<
            { readonly rids: readonly [string, string] },
            {
              readonly tokens: ReadonlyArray<ConfirmationToken>;
              readonly rids: readonly [string, string];
            }
          >(
            { key: "families.apply-two-step" },
            {
              bind: (input, { mintConfirmation }) =>
                Effect.gen(function* () {
                  const { doc, revision } = yield* (yield* WorkRead).get(FAMILIES_WORK);
                  const tokens = input.rids.map((stepId, index) => {
                    const path = ["cells", `s${index + 1}`];
                    return mintConfirmation({
                      work: FAMILIES_WORK,
                      consumedAt: revision,
                      path,
                      valueHash: valueHashOf(valueAt(doc, path)),
                      stepId,
                    });
                  });
                  return {
                    prepared: { rids: input.rids, tokens },
                    claims: [],
                    consumes: [],
                    footprint: [],
                    target: { kind: "document", key: DOC, fence: FENCE },
                  };
                }),
              run: (prepared, step) =>
                Effect.gen(function* () {
                  const first = yield* step.native({
                    key: "families.step1",
                    sessionId: SESSION,
                    body: { step: 1 },
                    target: { key: DOC, fence: FENCE },
                    requestId: prepared.rids[0],
                  });
                  if (first.outcome.kind !== "succeeded") {
                    return yield* new Refused({
                      problem: `step1.${first.outcome.kind}`,
                      status: 500,
                      message: "step 1 failed",
                    });
                  }
                  yield* Deferred.succeed(pause.reached, undefined);
                  yield* Deferred.await(pause.resume);
                  const second = yield* step
                    .native({
                      key: "families.step2",
                      sessionId: SESSION,
                      body: { step: 2 },
                      target: { key: DOC, fence: FENCE },
                      requestId: prepared.rids[1],
                    })
                    .pipe(
                      Effect.tapError((r) => Effect.sync(() => void step2Problems.push(r.problem))),
                    );
                  if (second.outcome.kind !== "succeeded") {
                    return yield* new Refused({
                      problem: `step2.${second.outcome.kind}`,
                      status: 500,
                      message: "step 2 failed",
                    });
                  }
                  return {
                    result: [first.outcome.result, second.outcome.result],
                    confirmedTokens: prepared.tokens.map((token, index) => ({
                      token,
                      evidence: {
                        kind: "op-attempt",
                        stepId: index === 0 ? first.stepId : second.stepId,
                      },
                    })),
                  };
                }),
            },
          );

        const pauseA = {
          reached: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const pauseB = {
          reached: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const step2ProblemsA: string[] = [];
        const step2ProblemsB: string[] = [];

        const cmdA = makeTwoStepCommand(pauseA, step2ProblemsA);
        const cmdB = makeTwoStepCommand(pauseB, step2ProblemsB);

        // Start the 2-step command on BOTH Host A and Host B; wait until both completed step 1 and paused before step 2.
        const twoStepFiberA = yield* Effect.forkChild(
          executeCommand(a, cmdA, { rids: ["a-step-1", "a-step-2"] }, peaWriterA, {
            id: "cmd-2step-a",
          }),
        );
        const twoStepFiberB = yield* Effect.forkChild(
          executeCommand(b, cmdB, { rids: ["b-step-1", "b-step-2"] }, peaWriterB, {
            id: "cmd-2step-b",
          }),
        );
        yield* Deferred.await(pauseA.reached);
        yield* Deferred.await(pauseB.reached);

        // Also start an in-flight action + a queued action behind it on Host A's same `{ thread: "t-shared", turn: "u-1" }`
        // to prove in-flight cancel AND queued cancel-before-run (zero POST /op/run)!
        const singleStepCmd: Command<{ readonly rid: string }, { readonly rid: string }> = {
          key: "ducts.apply",
          bind: (input) =>
            Effect.succeed({
              prepared: input,
              claims: [],
              consumes: [],
              footprint: [],
              target: { kind: "document", key: DOC, fence: FENCE },
            }),
          run: (prepared, step) =>
            step
              .native({
                key: "ducts.apply.op",
                sessionId: SESSION,
                body: {},
                target: { key: DOC, fence: FENCE },
                requestId: prepared.rid,
              })
              .pipe(Effect.map((d) => ({ result: d.outcome }))),
        };

        const holdInflightA = yield* a.controls.revit.holdOp("a-inflight-1");
        const inflightFiberA = yield* Effect.forkChild(
          executeCommand(a, singleStepCmd, { rid: "a-inflight-1" }, peaWriterA, {
            id: "cmd-inflight-a",
          }),
        );
        yield* Deferred.await(holdInflightA.started);

        // Queued behind `a-inflight-1` in Host A's session serial slot — MUST never reach `POST /op/run`!
        const queuedFiberA = yield* Effect.forkChild(
          executeCommand(a, singleStepCmd, { rid: "a-queued-2" }, peaWriterA, {
            id: "cmd-queued-a",
          }),
        );
        for (let i = 0; i < 15; i++) yield* Effect.yieldNow;
        expect(a.controls.revit.executionCount(SESSION, "a-queued-2")).toBe(0);

        // Emit `{ type: "stop-requested", thread: "t-shared", turn: "u-1" }` ONLY on Host A's `PrincipalVerifier.runs`!
        yield* settle(
          Context.get(a.ctx, RunRegistry)
            .assertRunAdmission(peaIdA.caller)
            .pipe(
              Effect.match({
                onFailure: (r) => r.problem === "run.stopped",
                onSuccess: () => false,
              }),
            ),
          a.controls.principal.emitRun({
            type: "stop-requested",
            thread: "t-shared",
            turn: "u-1",
          }),
        );

        // 1. Host A refuses subsequent WorkWrite.put and HomesService.apply (even using already-minted `peaWriterA`)!
        const userHomeA = yield* userHomeOf(a);
        const homeAddrA: ContentAddress = {
          tier: "user",
          homeId: userHomeA.homeId,
          relPath: "Settings/stop-check.json",
        };
        expect(
          yield* refusalOf(
            Context.get(a.ctx, WorkWrite).put(
              FAMILIES_WORK,
              { doc: { illegalAfterStop: true }, expectedRevision: 1 },
              peaWriterA,
            ),
          ),
        ).toMatchObject({ status: 409, problem: "run.stopped" });
        expect(
          yield* refusalOf(
            Context.get(a.ctx, HomesService).apply(
              [homeEdit(homeAddrA, '{"stopped":true}', null)],
              peaWriterA,
            ),
          ),
        ).toMatchObject({ status: 409, problem: "run.stopped" });
        expect(yield* readHomeText(a, homeAddrA)).toBeNull();

        // 2. Release Host A's held in-flight step & paused 2-step command, AND Host B's paused 2-step command.
        yield* holdInflightA.release();
        yield* Deferred.succeed(pauseA.resume, undefined);
        yield* Deferred.succeed(pauseB.resume, undefined);

        const [twoStepResA, inflightResA, queuedResA, twoStepResB] = yield* Effect.all([
          Fiber.join(twoStepFiberA),
          Fiber.join(inflightFiberA),
          Fiber.join(queuedFiberA),
          Fiber.join(twoStepFiberB),
        ]);

        // Host A: in-flight cancelled, queued cancelled before POST /op/run, step 2 blocked with `run.stopped`, cells UNRETIRED!
        expect(inflightResA.state).toBe("cancelled");
        expect(queuedResA).toMatchObject({ state: "cancelled", notDispatched: true });
        expect(queuedResA.steps[0]).toMatchObject({ state: "cancelled", notDispatched: true });
        expect(a.controls.revit.executionCount(SESSION, "a-queued-2")).toBe(0);
        // ADR 0050 sticky dispatch stamp preserved in `op_attempt` while respecting the native cancelled-evidence trigger.
        const [queuedAttemptA] = yield* attemptRows(a, "cmd-queued-a");
        expect(queuedAttemptA).toMatchObject({ state: "unknown", evidenceSha: null });
        expect(queuedAttemptA!.dispatchedMs).not.toBeNull();

        expect(step2ProblemsA).toEqual(["run.stopped"]);
        expect(twoStepResA.state).toBe("incomplete");
        expect(twoStepResA.retirements).toEqual([]);
        expect(twoStepResA.steps.map((s) => [s.id, s.state])).toEqual([
          ["a-step-1", "succeeded"],
          ["a-step-2", "cancelled"],
        ]);
        expect(twoStepResA.steps[1]).toMatchObject({ notDispatched: true });
        expect(a.controls.revit.executionCount(SESSION, "a-step-2")).toBe(0);
        expect(yield* workDocOf(a, FAMILIES_WORK)).toEqual({
          cells: { s1: "pending-1", s2: "pending-2" },
        });

        // Host B: identical `{ thread: "t-shared", turn: "u-1" }` completed BOTH steps, retired cells, and still writes Work & Homes!
        expect(step2ProblemsB).toEqual([]);
        expect(twoStepResB.state).toBe("succeeded");
        expect(b.controls.revit.executionCount(SESSION, "b-step-1")).toBe(1);
        expect(b.controls.revit.executionCount(SESSION, "b-step-2")).toBe(1);
        expect(yield* workDocOf(b, FAMILIES_WORK)).toEqual({ cells: {} });

        const postStopWorkB = yield* Context.get(b.ctx, WorkWrite).put(
          ROOMS_WORK,
          { doc: { rooms: [{ id: "r-b", ok: true }] }, expectedRevision: 0 },
          peaWriterB,
        );
        expect(postStopWorkB.revision).toBe(1);

        const userHomeB = yield* userHomeOf(b);
        const homeAddrB: ContentAddress = {
          tier: "user",
          homeId: userHomeB.homeId,
          relPath: "Settings/stop-check.json",
        };
        const [homeWriteB] = yield* Context.get(b.ctx, HomesService).apply(
          [homeEdit(homeAddrB, '{"hostB":"still-running"}', null)],
          peaWriterB,
        );
        expect(homeWriteB!.seq).toBe(1);
        expect(yield* readHomeText(b, homeAddrB)).toBe('{"hostB":"still-running"}');
      }),
  );

  /* ── Scenario 8 ──────────────────────────────────────────────────────────────────────────── */

  effectTest(
    "Scenario 8: HeavyReadCache key isolation + stale latest + CheckpointHistory ?at= read-only & compare-now across two hosts",
    () =>
      Effect.gen(function* () {
        const liveReadCountA = yield* Ref.make(0);
        const liveReadCountB = yield* Ref.make(0);

        const makeSnapshotRead = (counter: Ref.Ref<number>) =>
          defineRead({
            key: "gate3.snapshot",
            input: z.object({ target: documentKeySchema, homeId: z.string() }),
            run: ({ target, homeId }) =>
              Effect.gen(function* () {
                const evalNumber = yield* Ref.updateAndGet(counter, (n) => n + 1);
                const docs = yield* (yield* RevitRead).documents;
                const work = yield* (yield* WorkRead).get(ROOMS_WORK);
                const file = yield* (yield* HomeRead).file({
                  tier: "user",
                  homeId,
                  relPath: "Settings/schedule.json",
                });
                return {
                  target,
                  evalNumber,
                  docCount: docs.length,
                  work: work.doc,
                  homeText: Option.isSome(file) ? decoder.decode(file.value.bytes) : null,
                };
              }),
          });

        const { a, b } = yield* bootTwoHosts(
          { name: "s8-host-a", core: { reads: [makeSnapshotRead(liveReadCountA)] } },
          { name: "s8-host-b", core: { reads: [makeSnapshotRead(liveReadCountB)] } },
        );
        yield* Effect.all([openDocument(a, 8101), openDocument(b, 8102)]);

        /* ── Part A: HeavyReadCache key isolation + stale `latest` + Host B isolation ── */
        const cacheA = Context.get(a.ctx, HeavyReadCache);
        const cacheB = Context.get(b.ctx, HeavyReadCache);
        const codec = jsonCacheCodec<{
          readonly host: string;
          readonly families: readonly string[];
        }>();
        const sharedKey1 = cacheKey(HEAVY_READ_KINDS.loadedFamilies, DOC, "rev:1");
        const newerKey2 = cacheKey(HEAVY_READ_KINDS.loadedFamilies, DOC, "rev:2");

        const [resA1, resB1] = yield* Effect.all(
          [
            cacheA.put(sharedKey1, codec, { host: "A", families: ["AHU-1", "VAV-2"] }),
            cacheB.put(sharedKey1, codec, { host: "B", families: ["RTU-9"] }),
          ],
          { concurrency: 2 },
        );
        expect(resB1.value).toEqual({ host: "B", families: ["RTU-9"] });
        expect(resB1.reused).toBe(false);
        const resA2 = Option.getOrThrow(yield* cacheA.get(sharedKey1, codec));
        expect(resA1.value).toEqual({ host: "A", families: ["AHU-1", "VAV-2"] });
        expect(resA2.value).toEqual(resA1.value);
        expect(resA1.blob).toEqual(resA2.blob);
        expect(resA1.reused).toBe(false);
        expect(resA2.reused).toBe(true);

        // Stale `latest`: newer digest `rev:2` is a cache miss, while `latest` returns the last captured
        // entry (`rev:1`) with its digest so callers can show the last capture marked stale!
        expect(Option.isNone(yield* cacheA.get(newerKey2, codec))).toBe(true);
        const staleLatestA = yield* cacheA.latest(HEAVY_READ_KINDS.loadedFamilies, DOC, codec);
        expect(Option.isSome(staleLatestA)).toBe(true);
        if (Option.isSome(staleLatestA)) {
          expect(staleLatestA.value.value).toEqual({ host: "A", families: ["AHU-1", "VAV-2"] });
          expect(staleLatestA.value.digest).toBe(sharedKey1.digest);
          expect(staleLatestA.value.digest).not.toBe(newerKey2.digest);
          expect(staleLatestA.value.reused).toBe(true);
        }

        // Storing a newer digest advances Host A's `latest` without touching Host B's `latest`.
        yield* TestClock.adjust("10 millis");
        yield* cacheA.put(newerKey2, codec, { host: "A", families: ["AHU-1", "VAV-2", "EF-3"] });
        const freshLatestA = yield* cacheA.latest(HEAVY_READ_KINDS.loadedFamilies, DOC, codec);
        const latestB = yield* cacheB.latest(HEAVY_READ_KINDS.loadedFamilies, DOC, codec);
        expect(Option.isSome(freshLatestA)).toBe(true);
        if (Option.isSome(freshLatestA)) {
          expect(freshLatestA.value.digest).toBe(newerKey2.digest);
          expect(freshLatestA.value.value.families).toEqual(["AHU-1", "VAV-2", "EF-3"]);
        }
        expect(Option.isSome(latestB)).toBe(true);
        if (Option.isSome(latestB)) {
          expect(latestB.value.digest).toBe(sharedKey1.digest);
          expect(latestB.value.value).toEqual({ host: "B", families: ["RTU-9"] });
        }

        /* ── Part B: CheckpointHistory `?at=` read-only & compare-now + Host B isolation ── */
        const ownerIdA = yield* identifyOn(a, OWNER);
        const ownerIdB = yield* identifyOn(b, OWNER);
        const ownerWriterA = yield* mintWriter(a, ownerIdA);
        const userHomeA = yield* userHomeOf(a);
        const schedAddrA: ContentAddress = {
          tier: "user",
          homeId: userHomeA.homeId,
          relPath: "Settings/schedule.json",
        };

        // Seed initial live Work & Home state on Host A.
        yield* Context.get(a.ctx, WorkWrite).put(
          ROOMS_WORK,
          { doc: { rooms: [{ id: "r1", cfm: 400 }] }, expectedRevision: 0 },
          ownerWriterA,
        );
        yield* Context.get(a.ctx, HomesService).apply(
          [homeEdit(schedAddrA, '{"version":1}', null)],
          ownerWriterA,
        );

        // Live read via ReadDoor keeps the publication off-path, then CheckpointHistory.record seals it + Work.
        const readDoorA = Context.get(a.ctx, ReadDoor);
        const readDoorB = Context.get(b.ctx, ReadDoor);
        const historyA = Context.get(a.ctx, CheckpointHistory);
        const historyB = Context.get(b.ctx, CheckpointHistory);

        const liveBefore = yield* readDoorA
          .value({
            read: "gate3.snapshot",
            args: { target: DOC, homeId: userHomeA.homeId },
          })
          .pipe(Effect.provideService(RequestIdentity, ownerIdA));
        expect(yield* Ref.get(liveReadCountA)).toBe(1);
        expect(liveBefore.value).toEqual({
          target: DOC,
          evalNumber: 1,
          docCount: 1,
          work: { rooms: [{ id: "r1", cfm: 400 }] },
          homeText: '{"version":1}',
        });

        const point = yield* historyA.record(DOC, { kind: "captured" });
        expect(point.document).toBe(DOC);
        expect(point.seq).toBe(1);

        // Mutate live Work and Home state on Host A AFTER sealing `point`.
        yield* Context.get(a.ctx, WorkWrite).put(
          ROOMS_WORK,
          { doc: { rooms: [{ id: "r1", cfm: 999 }] }, expectedRevision: 1 },
          ownerWriterA,
        );
        yield* Context.get(a.ctx, HomesService).apply(
          [homeEdit(schedAddrA, '{"version":2}', '{"version":1}')],
          ownerWriterA,
        );

        // `?at=` read on Host A returns the exact historical snapshot with ZERO live reader calls!
        const historicalAnswer = yield* readDoorA
          .value({
            read: "gate3.snapshot",
            args: { target: DOC, homeId: userHomeA.homeId },
            selection: savedAt(point.id),
          })
          .pipe(Effect.provideService(RequestIdentity, ownerIdA));
        expect(historicalAnswer).toEqual(liveBefore);
        expect(yield* Ref.get(liveReadCountA)).toBe(1);

        // Stored checkpoint also holds the sealed historical Work (`cfm: 400`).
        const sealedA = yield* historyA.at(point.id);
        expect(Option.isSome(sealedA)).toBe(true);
        if (Option.isSome(sealedA)) {
          const sealedDoc = { rooms: [{ id: "r1", cfm: 400 }] };
          const sealedBytes = encoder.encode(JSON.stringify(sealedDoc));
          expect(sealedA.value.work).toEqual([
            {
              key: ROOMS_WORK,
              revision: 1,
              sha256: sha256Hex(sealedBytes),
              sizeBytes: sealedBytes.byteLength,
              doc: sealedDoc,
            },
          ]);
        }

        // Compare-now: live read on Host A executes live (`evalNumber: 2`) and reflects the mutated state!
        const liveNow = yield* readDoorA
          .value({
            read: "gate3.snapshot",
            args: { target: DOC, homeId: userHomeA.homeId },
          })
          .pipe(Effect.provideService(RequestIdentity, ownerIdA));
        expect(yield* Ref.get(liveReadCountA)).toBe(2);
        expect(liveNow.value).toEqual({
          target: DOC,
          evalNumber: 2,
          docCount: 1,
          work: { rooms: [{ id: "r1", cfm: 999 }] },
          homeText: '{"version":2}',
        });

        // Host B sees ZERO of Host A's checkpoint points and refuses `?at=point.id` with 409 history.unavailable.
        expect(yield* historyB.list(DOC)).toEqual([]);
        expect(Option.isNone(yield* historyB.at(point.id))).toBe(true);
        expect(
          yield* refusalOf(
            readDoorB
              .value({
                read: "gate3.snapshot",
                args: { target: DOC, homeId: userHomeA.homeId },
                selection: savedAt(point.id),
              })
              .pipe(Effect.provideService(RequestIdentity, ownerIdB)),
          ),
        ).toMatchObject({ status: 409, problem: "history.unavailable" });
        expect(yield* Ref.get(liveReadCountB)).toBe(0);
      }),
  );
});

/* ── J2 · One host selection rule, immutable retained inputs ──────────────────────────────── */

const IDENTITY_16 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const LINK_DOC: DocumentKey = documentKeySchema.parse(
  "cloud:model-22222222-2222-2222-2222-222222222222",
);
const OTHER_DOC: DocumentKey = documentKeySchema.parse(
  "cloud:model-33333333-3333-3333-3333-333333333333",
);
const SPACE_BASIS = { key: DOC, source: DOC, fence: FENCE, revision: 9 };
const LINK_AT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 40, 0, 0, 1];
/** The links Revit reads loaded while `spaceCapture`'s link is at its default revision. */
const LINK_LOADED: ReadonlyArray<LoadedLink> = [{ key: LINK_DOC, revision: 5 }];
/** A C# `Omission` of unknown extent in the link, as Newtonsoft writes it. */
const SEEN_OMISSION = {
  placement: { hostDocumentKey: DOC, linkUniqueId: "link-1" },
  subjectUniqueId: "duct-7",
  reason: "deferred",
};
const RECIPE = "c".repeat(64);

/** C# `Aabb` from `[minX, minY, minZ, maxX, maxY, maxZ]`. */
const box = ([minX, minY, minZ, maxX, maxY, maxZ]: ReadonlyArray<number>) => ({
  minX,
  minY,
  minZ,
  maxX,
  maxY,
  maxZ,
});

/**
 * One replayable capture of `DOC` at `SPACE_BASIS` with a host and one linked source. A capture's
 * ID is its manifest digest, so reach, omissions, the link's revision and transform, time and
 * origin each make a distinct observation.
 */
const spaceCapture = (o: {
  readonly observedAt: string;
  readonly reach: ReadonlyArray<number>;
  readonly omissions: ReadonlyArray<unknown>;
  readonly linkRevision?: number;
  readonly linkToHost?: ReadonlyArray<number>;
  readonly origin?: SelectionOrigin;
}): SpaceCapture => {
  const linkBasis = {
    key: LINK_DOC,
    source: LINK_DOC,
    fence: LINK_FENCE,
    revision: o.linkRevision ?? 5,
  };
  const region = { hostDocumentKey: DOC, fence: FENCE, revision: 9 };
  const searched = {
    ...region,
    reach: o.reach,
    rules: {
      sources: ["Host", "RevitLink"],
      categories: [],
      kinds: ["Solid"],
      layers: [],
      exclusions: [],
      acquisitionRequested: true,
    },
    omissions: o.omissions,
    // C# `SourceObservation`s: the model state (`basisId`) this capture read.
    sources: [
      {
        placement: { hostDocumentKey: DOC },
        documentKey: DOC,
        revision: { kind: "observed", changeRevision: 9, opening: FENCE, basis: SPACE_BASIS },
        toHost: IDENTITY_16,
        availability: "loaded",
        openWorksets: "",
      },
      {
        placement: { hostDocumentKey: DOC, linkUniqueId: "link-1" },
        documentKey: LINK_DOC,
        revision: {
          kind: "observed",
          changeRevision: linkBasis.revision,
          opening: LINK_FENCE,
          basis: linkBasis,
        },
        toHost: o.linkToHost ?? LINK_AT,
        availability: "loaded",
        openWorksets: "",
      },
    ],
  };
  return {
    manifest: {
      schema: SPACE_OBSERVATION_SCHEMA,
      origin: o.origin ?? { kind: "observed" },
      inputSchema: SPACE_SNAPSHOT_INPUT_SCHEMA,
      ruleVersion: "space-replay/1",
      observedAt: o.observedAt,
      host: SPACE_BASIS,
      sources: [
        {
          placement: { hostDocumentKey: DOC, linkUniqueId: null },
          basis: SPACE_BASIS,
          availability: "loaded",
          toHost: IDENTITY_16,
          openWorksets: "",
        },
        {
          placement: { hostDocumentKey: DOC, linkUniqueId: "link-1" },
          basis: linkBasis,
          availability: "loaded",
          toHost: o.linkToHost ?? LINK_AT,
          openWorksets: "",
        },
      ],
      chunks: [],
      scene: null,
      replay: {
        schemaVersion: 1,
        observedAt: o.observedAt,
        ruleVersion: "space-replay/1",
        frame: "host-internal-ft",
        basis: {
          hostDocumentKey: DOC,
          fence: FENCE,
          revision: 9,
          sources: searched.sources,
        },
        searches: [
          {
            boxes: [box(searched.reach)],
            detail: "mesh",
            rules: searched.rules,
            omissions: searched.omissions,
          },
        ],
        coverage: [],
        sources: searched.sources.map((source, sourceIndex) => ({
          sourceIndex,
          kind: sourceIndex === 0 ? "Host" : "RevitLink",
          placement: source.placement,
          documentKey: source.documentKey,
          elements: [],
        })),
        chunks: [],
      },
    },
    chunks: new Map(),
    scene: null,
  };
};

/**
 * The `Pe.Space.Runner` process boundary, counted: Gate 3 has no .NET runner, and every refusal
 * here must happen before one would spawn. It echoes the observation it was asked about.
 */
const countingRunner = () => {
  const asked: SpaceRunnerRequest[] = [];
  const runner = SpaceRunner.of({
    replay: (request) =>
      Effect.sync(() => {
        asked.push(request);
        const { snapshot, additionalSnapshots = [] } = request.request as {
          snapshot: { observationId: string };
          additionalSnapshots?: ReadonlyArray<{ observationId: string }>;
        };
        // As Pe.Space names a composed set: the digest of its constituent IDs, in order.
        const ids = [snapshot, ...additionalSnapshots].map((s) => s.observationId);
        return {
          status: "answered",
          gap: null,
          provenance: { observationId: ids.length === 1 ? ids[0] : sha256Hex(ids.join("|")) },
          route: { replayed: snapshot.observationId },
        };
      }),
  });
  return { asked, runner };
};

const askSpace = (
  host: ComposedHost,
  runner: SpaceRunner["Service"],
  input: SpaceQueryInput,
  point: string | null,
) =>
  querySpace(input, point).pipe(
    Effect.provideService(SpaceRunner, runner),
    // These asks never stage a picture; a scene ask here would refuse at the inbox, not pass.
    Effect.provide(SpaceStagingInbox.unavailable),
    Effect.provideContext(host.ctx),
  );

const ROUTE_QUESTION = { kind: "route" as const, route: { corridor: [0, 0, 0, 1, 1, 1] } };

/** Boot, run `body`, then close that host's whole scope: the next boot is a restart. */
const withHost = <A, E>(
  spec: BootHostSpec,
  body: (host: ComposedHost) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const memo = yield* Layer.makeMemoMap;
    const scope = yield* Scope.make();
    const exit = yield* Effect.exit(Effect.flatMap(bootHost(spec, memo, scope), body));
    yield* Scope.close(scope, Exit.void);
    return yield* exit;
  });

describe("J2 · one host selection rule over immutable retained inputs", () => {
  effectTest(
    "the 400 CFM answer keeps its consumed revision 1 beside point 2's revision 2 at 999 CFM, through 300 edits, cache clearing and restart",
    () =>
      Effect.gen(function* () {
        // Witness the input at evaluation; the stamper must agree with it.
        const revisionsRead = yield* Ref.make<readonly number[]>([]);
        const rooms = defineRead({
          key: "gate3.rooms",
          input: z.object({ target: documentKeySchema }),
          run: ({ target }) =>
            Effect.gen(function* () {
              const work = yield* (yield* WorkRead).get(bindWork("rooms", target));
              yield* Ref.update(revisionsRead, (seen) => [...seen, work.revision]);
              return work.doc;
            }),
        });
        const durable = makeDurableStorage();
        const spec: BootHostSpec = { name: "j2-capture", core: { reads: [rooms] }, durable };
        const request = { read: rooms.key, args: { target: DOC } };
        const original = { rooms: [{ id: "r1", cfm: 400 }] };
        const edited = { rooms: [{ id: "r1", cfm: 999 }] };
        const ref = (revision: number, doc: unknown) => {
          const bytes = encoder.encode(JSON.stringify(doc));
          return { key: ROOMS_WORK, revision, sha256: sha256Hex(bytes), sizeBytes: bytes.length };
        };
        const consumed = ref(1, original);
        const captured = ref(2, edited);

        const { answer, first, second } = yield* withHost(spec, (host) =>
          Effect.gen(function* () {
            const owner = yield* identifyOn(host, OWNER);
            const by = yield* mintWriter(host, owner);
            const work = Context.get(host.ctx, WorkWrite);
            const history = Context.get(host.ctx, CheckpointHistory);
            yield* work.put(ROOMS_WORK, { doc: original, expectedRevision: 0 }, by);
            const answer = yield* Context.get(host.ctx, ReadDoor)
              .value(request)
              .pipe(Effect.provideService(RequestIdentity, owner));
            expect(answer.value).toEqual(original);
            const first = yield* history.record(DOC, { kind: "captured" });
            yield* work.put(ROOMS_WORK, { doc: edited, expectedRevision: 1 }, by);
            const second = yield* history.record(DOC, { kind: "captured" });

            // > 256 Work edits: the undo tail is pruned; neither retained revision depends on it.
            for (let revision = 2; revision < 302; revision++)
              yield* work.put(
                ROOMS_WORK,
                { doc: { rooms: [{ id: "r1", cfm: revision }] }, expectedRevision: revision },
                by,
              );
            const tail = yield* Context.get(host.ctx, WorkRead)
              .history(ROOMS_WORK)
              .pipe(Effect.provide(feedDepsSink));
            expect(tail.length).toBeLessThanOrEqual(256);
            expect(tail.some((edit) => edit.revision <= 2)).toBe(false);

            // Cache clearing: every disposable row and byte goes; History owns none of them.
            const cache = Context.get(host.ctx, HeavyReadCache);
            yield* cache.put(
              cacheKey(HEAVY_READ_KINDS.schedule, DOC, "j2"),
              jsonCacheCodec<unknown>(),
              { rows: 1 },
            );
            expect(yield* cache.invalidateScope(DOC)).toBe(1);
            expect((yield* cache.reclaim).blobs).toBe(1);
            return { answer, first, second };
          }),
        );

        // Restart: fresh layers, a fresh cache and journal, over the same pe.db and CAS.
        yield* withHost(spec, (host) =>
          Effect.gen(function* () {
            const owner = yield* identifyOn(host, OWNER);
            const history = Context.get(host.ctx, CheckpointHistory);
            const door = Context.get(host.ctx, ReadDoor);
            const atFirst = Option.getOrThrow(yield* history.at(first.id));
            const atSecond = Option.getOrThrow(yield* history.at(second.id));
            for (const view of [atFirst, atSecond]) {
              expect(view.gaps).toEqual([]);
              // The saved answer keeps the exact Work it consumed, frozen at evaluation.
              expect(view.publications).toEqual([
                {
                  read: rooms.key,
                  argsKey: canonicalRouteInput(request.args),
                  answer,
                  inputs: { work: [consumed] },
                },
              ]);
              const replay = yield* door
                .value({ ...request, selection: savedAt(view.point.id) })
                .pipe(Effect.provideService(RequestIdentity, owner));
              expect(replay).toEqual(answer);
            }
            // Separately, each point's captured Work.
            expect(atFirst.work).toEqual([{ ...consumed, doc: original }]);
            expect(atSecond.work).toEqual([{ ...captured, doc: edited }]);
            // Point 2 is the honest mismatch: a 400 CFM answer beside 999 CFM intent.
            expect(atSecond.publications[0]!.inputs.work[0]!.revision).toBe(1);
            expect(Option.getOrThrow(yield* history.consumedWork(consumed))).toEqual(original);
            expect(Option.getOrThrow(yield* history.consumedWork(captured))).toEqual(edited);

            // Byte ledger: revision 1 is held once and pinned twice (point 1's captured Work, and
            // the consumed input of the saved answer point 1 stores; point 2 inherits that answer
            // without storing it again); revision 2 once.
            const ledger = yield* Context.get(host.ctx, AuthorityDb)
              .read((db) =>
                Object.fromEntries(
                  db
                    .select({ ns: historyKv.ns, key: historyKv.key, value: historyKv.value })
                    .from(historyKv)
                    .where(inArray(historyKv.ns, ["history_blob_ref", "history_meta"]))
                    .all()
                    .map((row) => [row.key, row.value]),
                ),
              )
              .pipe(Effect.orDie);
            expect(ledger[consumed.sha256]).toBe(`2:${consumed.sizeBytes}`);
            expect(ledger[captured.sha256]).toBe(`1:${captured.sizeBytes}`);
          }),
        );
        expect(yield* Ref.get(revisionsRead)).toEqual([1]);
      }),
  );

  effectTest(
    "point A keeps observation A's omissions after B arrives; only a labelled analysis uses B, and only when its revisions and transforms match",
    () =>
      Effect.gen(function* () {
        const { asked, runner } = countingRunner();
        yield* withHost({ name: "j2-evidence" }, (host) =>
          Effect.gen(function* () {
            // Open at the captures' basis: point A is sealed at their attested model state.
            yield* openDocument(host, 9101, "Hospital.rvt", SPACE_BASIS.revision, LINK_LOADED);
            const space = Context.get(host.ctx, SpaceObservations);
            const history = Context.get(host.ctx, CheckpointHistory);
            const publish = (capture: SpaceCapture) =>
              Effect.map(space.publish(capture), (p) => p.record);
            const a = yield* publish(
              spaceCapture({
                observedAt: "2026-12-17T09:00:00.000Z",
                reach: [0, 0, 0, 10, 10, 10],
                omissions: [SEEN_OMISSION],
              }),
            );
            const pointA = yield* history.record(DOC, { kind: "captured" });
            const b = yield* publish(
              spaceCapture({
                observedAt: "2026-12-17T10:00:00.000Z",
                reach: [0, 0, 0, 20, 20, 20],
                omissions: [],
              }),
            );
            const laterRevision = yield* publish(
              spaceCapture({
                observedAt: "2026-12-17T11:00:00.000Z",
                reach: [0, 0, 0, 20, 20, 20],
                omissions: [],
                linkRevision: 6,
              }),
            );
            const moved = yield* publish(
              spaceCapture({
                observedAt: "2026-12-17T12:00:00.000Z",
                reach: [0, 0, 0, 20, 20, 20],
                omissions: [],
                linkToHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 41, 0, 0, 1],
              }),
            );

            // Reopening point A: its membership is exactly A (the last commit before its seal), and
            // A replays with A's omissions. Never asked before the seal, the answer is a new one:
            // labelled analysis, over A's own evidence only.
            const view = Option.getOrThrow(yield* history.at(pointA.id));
            expect(view.observedThrough).toBe(a.commitSeq);
            const saved = yield* askSpace(
              host,
              runner,
              { observationId: a.observationId, documentKey: DOC, question: ROUTE_QUESTION },
              pointA.id,
            );
            expect(saved).toMatchObject({
              status: "answered",
              selection: {
                intent: "analysis",
                point: pointA.id,
                origin: "observed",
                alternative: null,
                laterEvidence: [],
              },
            });
            const replayed = asked.at(-1)!.request as {
              snapshot: { observationId: string; searches: Array<{ omissions: unknown[] }> };
            };
            expect(replayed.snapshot.observationId).toBe(a.observationId);
            expect(replayed.snapshot.searches[0]?.omissions).toEqual([SEEN_OMISSION]);

            // B is not point A's evidence: saved intent gaps it without replaying anything.
            const before = asked.length;
            const outside = yield* askSpace(
              host,
              runner,
              { observationId: b.observationId, documentKey: DOC, question: ROUTE_QUESTION },
              pointA.id,
            );
            expect([outside.status, outside.gap?.kind]).toEqual(["gap", "outside-point"]);
            expect(asked.length).toBe(before);

            // A labelled analysis may use B: same host basis, link revision and transform.
            const analysis = yield* askSpace(
              host,
              runner,
              {
                observationId: b.observationId,
                intent: "analysis",
                question: ROUTE_QUESTION,
              },
              pointA.id,
            );
            expect(analysis).toMatchObject({
              status: "answered",
              selection: {
                intent: "analysis",
                point: pointA.id,
                origin: "observed",
                alternative: null,
                laterEvidence: [b.observationId],
              },
            });
            expect(asked.length).toBe(before + 1);

            // ... but never evidence read at another link revision or transform.
            // Another link revision or transform is another model state: never this point's.
            for (const later of [laterRevision, moved]) {
              const refused = yield* askSpace(
                host,
                runner,
                {
                  observationId: later.observationId,
                  intent: "analysis",
                  question: ROUTE_QUESTION,
                },
                pointA.id,
              );
              expect([refused.status, refused.gap?.kind]).toEqual(["gap", "incompatible-evidence"]);
            }
            expect(asked.length).toBe(before + 1);
            // Point A still shows A's original omissions after all of it.
            const reopened = Option.getOrThrow(
              yield* space.readVerifiedObservation(a.observationId),
            );
            expect(
              reopened.kind === "verified" && reopened.manifest.replay.searches[0]?.omissions,
            ).toEqual([SEEN_OMISSION]);
          }),
        );
      }),
  );

  effectTest(
    "wrong document, trial-as-reality and a verified ID of another model, basis or point all refuse before any replay, even after restart",
    () =>
      Effect.gen(function* () {
        const { asked, runner } = countingRunner();
        const durable = makeDurableStorage();
        const spec: BootHostSpec = { name: "j2-refusals", durable };
        const trialOrigin: SelectionOrigin = {
          kind: "rehearsal",
          run: "rehearsal-1",
          recipeSha256: RECIPE,
          inputs: [],
        };
        const capture = (origin?: SelectionOrigin) =>
          spaceCapture({
            observedAt: "2026-12-17T09:00:00.000Z",
            reach: [0, 0, 0, 10, 10, 10],
            omissions: [],
            ...(origin ? { origin } : {}),
          });
        const refusalOf = <A>(effect: Effect.Effect<A, Refused>) =>
          Effect.flip(effect).pipe(Effect.map((r) => ({ status: r.status, problem: r.problem })));

        const { real, trial, pointA, later } = yield* withHost(spec, (host) =>
          Effect.gen(function* () {
            const space = Context.get(host.ctx, SpaceObservations);
            const history = Context.get(host.ctx, CheckpointHistory);
            const resolver = Context.get(host.ctx, DesignSelectionResolver);
            const real = (yield* space.publish(capture())).record;
            // Identical geometry, rehearsal origin: a distinct record no real lookup reaches.
            const trial = (yield* space.publish(capture(trialOrigin))).record;
            expect(trial.observationId).not.toBe(real.observationId);
            expect(trial.origin).toEqual(trialOrigin);
            expect((yield* space.getByBasisId(real.basisId)).map((r) => r.observationId)).toEqual([
              real.observationId,
            ]);
            expect((yield* space.getByBasis(SPACE_BASIS)).map((r) => r.observationId)).toEqual([
              real.observationId,
            ]);
            const pointA = yield* history.record(DOC, { kind: "captured" });
            const later = (yield* space.publish(
              spaceCapture({
                observedAt: "2026-12-17T10:00:00.000Z",
                reach: [0, 0, 0, 20, 20, 20],
                omissions: [],
              }),
            )).record;
            // The watermark covers the trial's commit too; membership still holds only observed
            // reality, because the resolver admits observed origins alone (refused below).
            expect(Option.getOrThrow(yield* history.at(pointA.id)).observedThrough).toBe(
              trial.commitSeq,
            );

            // (a) Wrong document: a point of DOC never answers for another document.
            expect(yield* refusalOf(resolver.point(savedAt(pointA.id, OTHER_DOC)))).toEqual({
              status: 409,
              problem: "selection.document-mismatch",
            });
            expect(
              yield* refusalOf(resolver.savedWork(savedAt(pointA.id, OTHER_DOC), "rooms")),
            ).toEqual({ status: 409, problem: "selection.document-mismatch" });
            expect(
              yield* refusalOf(
                askSpace(
                  host,
                  runner,
                  {
                    observationId: real.observationId,
                    documentKey: OTHER_DOC,
                    question: ROUTE_QUESTION,
                  },
                  pointA.id,
                ),
              ),
            ).toEqual({ status: 409, problem: "selection.document-mismatch" });
            return { real, trial, pointA, later };
          }),
        );

        // Restart, then (b) and (c) on fresh layers over the same pe.db and CAS.
        yield* withHost(spec, (host) =>
          Effect.gen(function* () {
            const space = Context.get(host.ctx, SpaceObservations);
            const owner = yield* identifyOn(host, OWNER);
            // The read door's own check: args naming DOC under a selection of another document.
            expect(
              yield* refusalOf(
                Context.get(host.ctx, ReadDoor)
                  .value({
                    read: "gate3.snapshot",
                    args: { target: DOC },
                    selection: savedAt(pointA.id, OTHER_DOC),
                  })
                  .pipe(Effect.provideService(RequestIdentity, owner)),
              ),
            ).toEqual({ status: 409, problem: "selection.document-mismatch" });

            // (b) A rehearsal by its exact ID never answers as observed reality, live or at a point.
            for (const point of [null, pointA.id])
              expect(
                yield* refusalOf(
                  askSpace(
                    host,
                    runner,
                    {
                      observationId: trial.observationId,
                      documentKey: DOC,
                      question: ROUTE_QUESTION,
                    },
                    point,
                  ),
                ),
              ).toEqual({ status: 409, problem: "selection.trial-not-reality" });
            expect((yield* space.getByBasisId(real.basisId)).map((r) => r.observationId)).toEqual([
              later.observationId,
              real.observationId,
            ]);

            // (c) A verified observation ID paired with another model, basis or point.
            const verified = Option.getOrThrow(
              yield* space.readVerifiedObservation(real.observationId),
            );
            expect(verified.kind).toBe("verified");
            const gaps = [
              [{ observationId: real.observationId, documentKey: OTHER_DOC }, null],
              [
                { observationId: real.observationId, basis: { ...SPACE_BASIS, revision: 10 } },
                null,
              ],
              [{ observationId: later.observationId, documentKey: DOC }, pointA.id],
            ] as const;
            const kinds: Array<unknown> = [];
            for (const [input, point] of gaps) {
              const result = yield* askSpace(
                host,
                runner,
                { ...input, question: ROUTE_QUESTION },
                point,
              );
              expect([result.status, result.answer]).toEqual(["gap", null]);
              kinds.push(result.gap?.kind);
            }
            expect(kinds).toEqual(["other-document", "other-basis", "outside-point"]);
          }),
        );
        // Not one refusal reached the runner.
        expect(asked.length).toBe(0);
      }),
  );
});

describe("Selection review: point membership, basis under a point, saved-only door, History stop", () => {
  effectTest(
    "CEX1 a saved basis-only ask under point A answers from A's own capture after a later same-basis capture B",
    () =>
      Effect.gen(function* () {
        const { asked, runner } = countingRunner();
        yield* withHost({ name: "sel-cex1" }, (host) =>
          Effect.gen(function* () {
            // Open at the captures' basis: point A is sealed at their attested model state.
            yield* openDocument(host, 9102, "Hospital.rvt", SPACE_BASIS.revision, LINK_LOADED);
            const space = Context.get(host.ctx, SpaceObservations);
            const history = Context.get(host.ctx, CheckpointHistory);
            const a = (yield* space.publish(
              spaceCapture({
                observedAt: "2026-12-17T09:00:00.000Z",
                reach: [0, 0, 0, 10, 10, 10],
                omissions: [SEEN_OMISSION],
              }),
            )).record;
            const pointA = yield* history.record(DOC, { kind: "captured" });
            // Same opening and revision, another region, no edit between: the newest at this basis.
            const b = (yield* space.publish(
              spaceCapture({
                observedAt: "2026-12-17T10:00:00.000Z",
                reach: [50, 50, 50, 60, 60, 60],
                omissions: [],
              }),
            )).record;
            const replayed = () =>
              asked.map(
                (r) =>
                  (r.request as { snapshot: { observationId: string } }).snapshot.observationId,
              );

            const saved = yield* askSpace(
              host,
              runner,
              { basis: SPACE_BASIS, question: ROUTE_QUESTION },
              pointA.id,
            );
            // Never asked before the seal: a new answer over A's own capture, labelled analysis.
            expect([saved.status, saved.provenance?.observationId, saved.selection]).toEqual([
              "answered",
              a.observationId,
              {
                intent: "analysis",
                point: pointA.id,
                origin: "observed",
                alternative: null,
                laterEvidence: [],
              },
            ]);
            // Analysis prefers the point's own member too: B is never swapped in while A matches.
            const analysis = yield* askSpace(
              host,
              runner,
              { basis: SPACE_BASIS, intent: "analysis", question: ROUTE_QUESTION },
              pointA.id,
            );
            expect([analysis.provenance?.observationId, analysis.selection]).toEqual([
              a.observationId,
              {
                intent: "analysis",
                point: pointA.id,
                origin: "observed",
                alternative: null,
                laterEvidence: [],
              },
            ]);
            // Live, the newest capture at the basis answers.
            const live = yield* askSpace(
              host,
              runner,
              { basis: SPACE_BASIS, question: ROUTE_QUESTION },
              null,
            );
            expect(live.provenance?.observationId).toBe(b.observationId);
            expect(replayed()).toEqual([a.observationId, a.observationId, b.observationId]);
          }),
        );
      }),
  );

  effectTest(
    "CEX3 a point's History bytes do not grow with past captures: 200 capture+point cycles fit 400 000 bytes",
    () =>
      Effect.gen(function* () {
        yield* withHost({ name: "sel-cex3", core: { history: { maxBytes: 400_000 } } }, (host) =>
          Effect.gen(function* () {
            const space = Context.get(host.ctx, SpaceObservations);
            const history = Context.get(host.ctx, CheckpointHistory);
            const total = Context.get(host.ctx, AuthorityDb)
              .read((db) =>
                db
                  .select({ value: historyKv.value })
                  .from(historyKv)
                  .where(eq(historyKv.ns, "history_meta"))
                  .get(),
              )
              .pipe(
                Effect.orDie,
                Effect.map((row) => Number(row?.value ?? 0)),
              );
            const sizes = new Map<number, number>();
            for (let i = 1; i <= 200; i++) {
              yield* space.publish(
                spaceCapture({
                  observedAt: new Date(Date.UTC(2026, 11, 17, 0, 0, i)).toISOString(),
                  reach: [i, 0, 0, i + 1, 1, 1],
                  omissions: [],
                }),
              );
              yield* history.record(DOC, { kind: "captured" });
              if ([1, 100, 200].includes(i)) sizes.set(i, yield* total);
            }
            const early = (sizes.get(100)! - sizes.get(1)!) / 99;
            const late = (sizes.get(200)! - sizes.get(100)!) / 100;
            expect(sizes.get(200)!).toBeLessThan(400_000);
            // O(1) per point: the hundredth hundred costs what the first did (digit growth only).
            expect(late).toBeLessThan(early + 4);
            expect(Option.isNone(yield* history.stopped(DOC))).toBe(true);
          }),
        );
      }),
  );

  effectTest(
    "CEX4 ReadDoor never runs a selection live: a non-saved point intent does not compile, nor run",
    () =>
      Effect.gen(function* () {
        const reads = yield* Ref.make(0);
        const live = defineRead({
          key: "sel.live",
          input: z.object({ target: documentKeySchema }),
          run: () =>
            Effect.as(
              Ref.update(reads, (n) => n + 1),
              { now: "live" },
            ),
        });
        yield* withHost({ name: "sel-cex4", core: { reads: [live] } }, (host) =>
          Effect.gen(function* () {
            const owner = yield* identifyOn(host, OWNER);
            const point = yield* Context.get(host.ctx, CheckpointHistory).record(DOC, {
              kind: "captured",
            });
            const exit = yield* Effect.exit(
              Context.get(host.ctx, ReadDoor)
                .value({
                  read: live.key,
                  args: { target: DOC },
                  // @ts-expect-error `ReadDoor.value` takes a saved selection only (`SavedSelection`).
                  selection: { ...savedAt(point.id), intent: "analysis" },
                })
                .pipe(Effect.provideService(RequestIdentity, owner)),
            );
            expect(exit._tag).toBe("Failure");
            expect(yield* Ref.get(reads)).toBe(0);
          }),
        );
      }),
  );

  effectTest("a refused seal is durable History state until the document's next point seals", () =>
    Effect.gen(function* () {
      yield* withHost({ name: "sel-stopped", core: { history: { maxBytes: 20_000 } } }, (host) =>
        Effect.gen(function* () {
          const history = Context.get(host.ctx, CheckpointHistory);
          const by = yield* mintWriter(host, yield* identifyOn(host, OWNER));
          const work = Context.get(host.ctx, WorkWrite);
          // The document's own Work fills History (a kept answer never can: it is bounded).
          yield* work.put(
            ROOMS_WORK,
            { doc: { pad: "x".repeat(30_000) }, expectedRevision: 0 },
            by,
          );
          const refused = yield* Effect.flip(history.record(DOC, { kind: "captured" }));
          expect(refused.problem).toBe("history.storage-full");
          const stopped = yield* history.stopped(DOC);
          expect(Option.getOrThrow(stopped)).toMatch(/^history\.storage-full: /);
          expect(Option.isNone(yield* history.stopped(OTHER_DOC))).toBe(true);
          yield* work.put(ROOMS_WORK, { doc: { pad: "small" }, expectedRevision: 1 }, by);
          yield* history.record(DOC, { kind: "captured" });
          expect(Option.isNone(yield* history.stopped(DOC))).toBe(true);
        }),
      );
    }),
  );
});

effectTest(
  "J8 · proposed Work revises only its design and selects exactly its base model state",
  () =>
    withHost({ name: "j8-design" }, (host) =>
      Effect.gen(function* () {
        yield* openDocument(host, 9101, "Hospital.rvt", SPACE_BASIS.revision, LINK_LOADED);
        const history = Context.get(host.ctx, CheckpointHistory);
        const alternatives = Context.get(host.ctx, DesignAlternatives);
        const select = Context.get(host.ctx, DesignSelectionResolver);
        const by = yield* mintWriter(host, yield* identifyOn(host, OWNER));
        const capture = (minute: number, linkRevision = 5) =>
          Context.get(host.ctx, SpaceObservations)
            .publish(
              spaceCapture({
                observedAt: new Date(Date.UTC(2026, 11, 17, 9, minute)).toISOString(),
                reach: [0, 0, 0, 10, 10, 10],
                omissions: [],
                linkRevision,
              }),
            )
            .pipe(Effect.map(({ record }) => record.observationId));
        const old = yield* capture(0, 4);
        const one = yield* capture(1);
        const two = yield* capture(2);
        const point = yield* history.record(DOC, { kind: "captured" });
        const later = yield* capture(3);
        const changed = yield* capture(4, 6);
        const { alternativeId: id } = yield* alternatives.fork(
          { document: DOC, point: point.id, name: "Layout B", readings: [], pins: [] },
          by,
        );
        const key = bindWork(SPACE_PROPOSALS_ROUTE, DOC);
        const subject = {
          placement: { hostDocumentKey: DOC, linkUniqueId: "link-1" },
          uniqueId: "duct",
        };
        const edit = { id: "remove-duct", kind: "remove", subject };
        const doc = { edits: [edit] };
        const stage = (doc: unknown) =>
          alternatives.revise(id, { expectedRevision: 0, work: [{ key, doc }] }, by);
        for (const invalid of [
          { ...doc, extra: true },
          { edits: [{ ...edit, delta: IDENTITY_16 }] },
          { edits: [edit, { ...edit, id: "second" }] },
          { edits: [edit, { ...edit, subject: { ...subject, uniqueId: "another" } }] },
        ])
          expect((yield* Effect.flip(stage(invalid))).problem).toBe("work.invalid");
        expect(
          (yield* Effect.flip(
            stage({
              edits: [
                {
                  ...edit,
                  subject: {
                    ...subject,
                    placement: { ...subject.placement, hostDocumentKey: OTHER_DOC },
                  },
                },
              ],
            }),
          )).problem,
        ).toBe("selection.document-mismatch");
        const revision = yield* stage(doc);
        expect(revision.revision).toBe(1);
        expect((yield* Effect.flip(stage(doc))).problem).toBe("alternative.stale");
        expect(
          (yield* Effect.flip(
            Context.get(host.ctx, WorkWrite).put(key, { doc, expectedRevision: 0 }, by),
          )).problem,
        ).toBe("work.alternative-only");
        expect(
          yield* alternatives.adopt(id, { expectedRevision: 1, resolutions: [] }, by),
        ).toMatchObject({
          kind: "nothing-to-adopt",
          published: [],
          skipped: [{ id: edit.id, reason: "spatial-proposal" }],
        });
        expect((yield* alternatives.get(id)).adoptions).toEqual([]);
        expect(yield* workDocOf(host, key)).toBeNull();

        const target = { kind: "alternative", id, revision: 1 } as const;
        const selection = { ...savedAt(point.id), target };
        const ask = (observationId?: string, intent: "analysis" | "saved" = "saved") =>
          select.evidence({
            document: DOC,
            selection: { ...selection, intent },
            observationId,
          });
        const answer = yield* ask();
        expect(answer).toMatchObject({
          kind: "resolved",
          proposals: doc,
          label: {
            point: point.id,
            origin: "proposed",
            alternative: {
              id,
              revision: 1,
              proposalsSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
            },
          },
        });
        if (answer.kind !== "resolved") throw Error("No design evidence");
        expect(answer.records.map((r) => r.observationId)).toEqual([two, one]);
        expect(yield* ask(old)).toMatchObject({ gap: { kind: "incompatible-evidence" } });
        expect(yield* ask(changed, "analysis")).toMatchObject({
          gap: { kind: "incompatible-evidence" },
        });
        expect(yield* ask(later)).toMatchObject({ gap: { kind: "outside-point" } });
        const analysis = yield* ask(later, "analysis");
        expect(analysis).toMatchObject({ label: { laterEvidence: [later] } });
        if (analysis.kind !== "resolved") throw Error("No analysis evidence");
        expect(analysis.records.map((r) => r.observationId)).toEqual([later, two, one]);
        expect(
          yield* Effect.flip(select.evidence({ document: OTHER_DOC, selection })),
        ).toMatchObject({ problem: "selection.document-mismatch", status: 409 });
        expect(
          yield* Effect.flip(
            select.evidence({
              document: DOC,
              selection: { ...selection, target: { ...target, revision: 2 } },
            }),
          ),
        ).toMatchObject({ problem: "alternative.unknown", status: 409 });
        const query = (at: string | null, input: SpaceQueryInput) =>
          querySpace(input, at).pipe(
            Effect.provide(SpaceRunner.unavailable),
            Effect.provide(SpaceStagingInbox.unavailable),
            Effect.provideContext(host.ctx),
          );
        const request = { alternative: { id, revision: 1 }, question: ROUTE_QUESTION };
        expect(yield* Effect.flip(query(point.id, request))).toMatchObject({
          problem: "read.invalid",
          status: 400,
        });
        expect(yield* Effect.flip(query(null, { ...request, basis: SPACE_BASIS }))).toMatchObject({
          problem: "read.invalid",
          status: 400,
        });
        expect(yield* query(null, { ...request, observationId: changed })).toMatchObject({
          status: "gap",
          selection: { origin: "proposed" },
        });
        const sealed = yield* history.record(DOC, { kind: "captured" });
        const view = Option.getOrThrow(yield* history.at(sealed.id));
        expect(view.work.some((w) => w.key.route === key.route)).toBe(false);
        expect(view.publications).toHaveLength(0);
        expect(
          (yield* Effect.flip(query(sealed.id, { question: ROUTE_QUESTION, intent: "saved" })))
            .problem,
        ).toBe("history.unavailable");
        // A missing edit must never turn revision 1 into a successful unedited design.
        host.controls.blobs.corrupt(
          sha256Hex(workContentBytes(doc)),
          workContentBytes({ edits: [] }),
        );
        expect(yield* Effect.flip(ask())).toMatchObject({
          problem: "alternative.gap",
          status: 409,
        });
      }),
    ),
);
