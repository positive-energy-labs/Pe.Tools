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
 *   8. `HeavyReadCache` single-flight + stale `latest` + `CheckpointHistory` `?at=` & compare-now
 */
import {
  bindWork,
  documentKeySchema,
  type Claim,
  type DocumentKey,
  type HumanVia,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { eq, sql } from "drizzle-orm";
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
import { homeWrite } from "../src/homes/index.ts";
import {
  ActionJournal,
  AuthorityDb,
  CheckpointHistory,
  ContentStore,
  DbError,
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
  TransportLost,
  WorkRead,
  WorkWrite,
  hostCoreLayer,
  identify,
  makeInProcDoor,
  sha256Hex,
  writer,
  writerFromContext,
  type Command,
  type CommandRetirementPlan,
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
  type Verified,
  type WireRequest,
  type Writer,
} from "../src/index.ts";
import { defineRead } from "../src/reads/index.ts";
import { effectTest } from "./effect-test.ts";
import {
  createInMemoryTestLayer,
  peDbSchema,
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
const FAMILIES_WORK: WorkKey = bindWork("families", DOC);
const ROOMS_WORK: WorkKey = bindWork("rooms", DOC);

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
  options?: { readonly title?: string; readonly event?: string; readonly keyEpoch?: number },
) =>
  JSON.stringify({
    ...(options?.event ? { event: options.event } : {}),
    incarnationId: FENCE.incarnationId,
    seq,
    documents: [
      {
        openId: FENCE.openId,
        key: DOC,
        fence: { ...FENCE, keyEpoch: options?.keyEpoch ?? FENCE.keyEpoch },
        title: options?.title ?? "Hospital.rvt",
        isActive: true,
        changeRevision,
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

const feedDepsSink = Layer.succeed(FeedDeps, { record: () => Effect.void });

interface BootHostSpec {
  readonly name: string;
  readonly core?: HostCoreOptions;
  /** Optional custom transport wrapper layered over the in-memory `RevitTransport`. */
  readonly wrapTransport?: (
    base: RevitTransport["Service"],
  ) => Effect.Effect<RevitTransport["Service"]>;
}

/**
 * Boots Host A and Host B concurrently in ONE process sharing ONE `Layer.MemoMap`, proving
 * `hostCoreLayer`'s `Layer.fresh` isolation on every scenario.
 */
const bootTwoHosts = (specA: BootHostSpec, specB: BootHostSpec) =>
  Effect.gen(function* () {
    const memo = yield* Layer.makeMemoMap;
    const scope = yield* Scope.Scope;

    const buildOne = (spec: BootHostSpec) =>
      Effect.gen(function* () {
        const memory = createInMemoryTestLayer({ serviceName: spec.name });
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

        return {
          name: spec.name,
          ctx,
          controls: memory.controls,
          exchanges,
        } satisfies ComposedHost;
      });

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

const openDocument = (host: ComposedHost, pid: number, title = "Hospital.rvt") =>
  Effect.gen(function* () {
    const fleet = Context.get(host.ctx, RevitFleet);
    yield* host.controls.revit.addSession(makeSession(SESSION, pid));
    yield* settle(
      Effect.map(fleet.roster, (r) => r.documents.length === 1),
      host.controls.revit.pushEvent(SESSION, sseSnapshot(0, 1, { title })),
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

  for (const scenario of ["write then write", "read then write", "cancel queued write"] as const)
    effectTest(`queue departure without any SSE: ${scenario}`, () =>
      Effect.gen(function* () {
        const { a } = yield* bootTwoHosts(
          {
            name: "queue",
            core: { fleet: { maxQueuePerSession: 1 } },
            wrapTransport: (base) =>
              Effect.succeed({
                ...base,
                exchange: (session, request) =>
                  base.exchange(session, request).pipe(
                    Effect.map((reply) => {
                      if (request.path !== "/op/run") return reply;
                      const frame = JSON.parse(decoder.decode(reply.body));
                      const touched =
                        frame.key === "long.read"
                          ? { kind: "none" }
                          : {
                              kind: "wrote",
                              transactions: ["apply"],
                              added: 0,
                              modified: 1,
                              deleted: 0,
                            };
                      return jsonWire(reply.status, { ...frame, touched });
                    }),
                  ),
              }),
          },
          { name: "independent" },
        );
        yield* a.controls.revit.addSession(makeSession(SESSION, 3101));
        const by = yield* mintWriter(a, yield* identifyOn(a, OWNER));
        const fleet = Context.get(a.ctx, RevitFleet);
        const journal = Context.get(a.ctx, ActionJournal);
        const target = { key: DOC, fence: FENCE };
        const command: Command<string, string> = {
          key: "parameters.apply",
          bind: (rid) =>
            Effect.succeed({
              prepared: rid,
              target: { kind: "document", ...target },
              claims: [{ kind: "receipt", id: rid === "retry" ? "plan-C" : `plan-${rid}` }],
              consumes: [
                {
                  kind: "document-write-seq",
                  probe: { key: DOC },
                  expected: fleet.writeSequence(DOC),
                },
              ],
              footprint: [],
            }),
          run: (requestId, step) =>
            step
              .native({
                key: requestId === "R" ? "long.read" : "parameters.apply.op",
                sessionId: SESSION,
                target,
                body: {},
                requestId,
              })
              .pipe(Effect.map((answer) => ({ result: answer.outcome }))),
        };
        const first = scenario === "write then write" ? "B" : "R";
        const held = yield* a.controls.revit.holdOp(first);
        const start = (id: string) => executeCommand(a, command, id, by, { id, wait: false });
        yield* start(first);
        yield* Deferred.await(held.started);
        yield* start("C");
        yield* settle(attemptRows(a, "C").pipe(Effect.map((rows) => rows.length === 1)));
        expect(yield* attemptRows(a, "C")).toMatchObject([
          { state: "pending", dispatchedMs: null },
        ]);
        // Prove C occupies the only waiting slot before releasing the first POST.
        const overflow = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "overflow",
            intentSha: sha256Hex("overflow"),
            sessionId: SESSION,
            key: "overflow",
            target,
            body: {},
            via: null,
          }),
        );
        yield* settle(
          attemptRows(a, "C").pipe(
            Effect.map(([row]) => overflow.pollUnsafe() !== undefined || row?.state !== "pending"),
          ),
        );
        expect(yield* attemptRows(a, "C")).toMatchObject([{ state: "pending" }]);
        const full = yield* Fiber.join(overflow);
        expect(full.outcome).toMatchObject({
          kind: "refused",
          message: expect.stringContaining("queue is full"),
        });
        if (scenario === "cancel queued write") yield* fleet.cancel("C");
        yield* held.release();
        expect((yield* journal.wait(first)).state).toBe("succeeded");
        const last = yield* journal.wait("C");
        if (scenario === "cancel queued write") {
          expect(last).toMatchObject({ state: "cancelled", notDispatched: true });
          expect(yield* attemptRows(a, "C")).toMatchObject([{ dispatchedMs: null }]);
          yield* start("retry");
          expect((yield* journal.wait("retry")).state).toBe("succeeded");
        } else if (scenario === "write then write") {
          expect(last).toMatchObject({
            state: "failed",
            status: 409,
            notDispatched: true,
            refusal: { kind: "stale", consumed: [{ kind: "document-write-seq" }] },
          });
          expect(yield* attemptRows(a, "C")).toMatchObject([
            { state: "refused", dispatchedMs: null },
          ]);
        } else expect(last.state).toBe("succeeded");
        expect(a.exchanges.map((r) => JSON.parse(r.body!).requestId)).toEqual(
          first === "B" ? ["B"] : ["R", scenario === "cancel queued write" ? "retry" : "C"],
        );
        expect(fleet.writeSequence(DOC)).toBe(1);
        expect(fleet.writeSequence(documentKeySchema.parse("other"))).toBe(0);
      }),
    );

  effectTest("a replacement incarnation on the same session cannot settle the old write", () =>
    Effect.gen(function* () {
      const { a } = yield* bootTwoHosts(
        { name: "restart", core: { fleet: { maxSettlementPolls: 0 } } },
        { name: "independent" },
      );
      yield* openDocument(a, 3101);
      const by = yield* mintWriter(a, yield* identifyOn(a, OWNER));
      const fleet = Context.get(a.ctx, RevitFleet);
      const journal = Context.get(a.ctx, ActionJournal);
      const command: Command<string, string> = {
        key: "parameters.apply",
        bind: (id) =>
          Effect.succeed({
            prepared: id,
            claims: [{ kind: "session-slot", selector: SESSION }],
            consumes: [],
            footprint: [],
          }),
        run: (requestId, step) =>
          Effect.gen(function* () {
            const target = (yield* fleet.roster).documents[0]!.act;
            yield* step.native({ requestId, target, sessionId: SESSION, key: "apply", body: {} });
            return {};
          }),
      };
      const run = (id: string) => executeCommand(a, command, id, by, { id });
      a.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
      expect((yield* run("old")).state).toBe("unknown");
      expect(yield* Effect.flip(run("blocked"))).toMatchObject({ problem: "action.claimed" });
      const next = sseSnapshot(0, 1).replaceAll(FENCE.incarnationId, "inc-2");
      yield* a.controls.revit.pushEvent(SESSION, next);
      yield* settle(fleet.roster.pipe(Effect.map((r) => r.sessions[0]?.incarnationId === "inc-2")));
      expect((yield* run("fresh")).state).toBe("succeeded");
      yield* journal.reconcile();
      expect((yield* journal.wait("old")).state).toBe("unknown");
      expect(a.exchanges.map((request) => request.method)).toEqual(["POST", "POST"]);
    }),
  );

  effectTest(
    "a replacement incarnation on the same session cannot settle a receipt-only unknown write",
    () =>
      Effect.gen(function* () {
        const { a } = yield* bootTwoHosts(
          { name: "restart-receipt-only", core: { fleet: { maxSettlementPolls: 0 } } },
          { name: "independent" },
        );
        yield* openDocument(a, 3101);
        const by = yield* mintWriter(a, yield* identifyOn(a, OWNER));
        const fleet = Context.get(a.ctx, RevitFleet);
        const journal = Context.get(a.ctx, ActionJournal);
        const command: Command<string, string> = {
          key: "parameters.apply",
          bind: (id) =>
            Effect.succeed({
              prepared: id,
              claims: [{ kind: "receipt", id: `plan-${id}` }],
              consumes: [],
              footprint: [],
            }),
          run: (requestId, step) =>
            Effect.gen(function* () {
              const target = (yield* fleet.roster).documents[0]!.act;
              yield* step.native({ requestId, target, sessionId: SESSION, key: "apply", body: {} });
              return {};
            }),
        };
        a.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        expect((yield* executeCommand(a, command, "old-rcpt", by, { id: "old-rcpt" })).state).toBe(
          "unknown",
        );
        const next = sseSnapshot(0, 1).replaceAll(FENCE.incarnationId, "inc-2");
        yield* a.controls.revit.pushEvent(SESSION, next);
        yield* settle(
          fleet.roster.pipe(Effect.map((r) => r.sessions[0]?.incarnationId === "inc-2")),
        );
        yield* journal.reconcile();
        expect((yield* journal.wait("old-rcpt")).state).toBe("unknown");
        expect(a.exchanges.map((request) => request.method)).toEqual(["POST"]);
      }),
  );

  effectTest("a document change while queued refuses the write before stamp or transport", () =>
    Effect.gen(function* () {
      const { a } = yield* bootTwoHosts({ name: "dispatch" }, { name: "independent" });
      yield* openDocument(a, 3101);
      const by = yield* mintWriter(a, yield* identifyOn(a, OWNER));
      const fleet = Context.get(a.ctx, RevitFleet);
      const mark = fleet.roster.pipe(Effect.map((r) => r.documents[0]!.changeRevision));
      const target = { key: DOC, fence: FENCE };
      const held = yield* a.controls.revit.holdOp("ahead");
      const blocker = yield* Effect.forkChild(
        fleet.dispatch({
          sessionId: SESSION,
          requestId: "ahead",
          intentSha: sha256Hex("ahead"),
          key: "ahead",
          target,
          body: {},
          via: null,
        }),
      );
      yield* Deferred.await(held.started);
      const command: Command<string, string> = {
        key: "parameters.apply",
        bind: (rid) =>
          Effect.gen(function* () {
            const changedAt = yield* mark;
            return {
              prepared: rid,
              claims: [
                { kind: "receipt", id: "preview" },
                {
                  kind: "parameter-target",
                  documentKey: DOC,
                  ownerUniqueId: "fan",
                  parameterKey: { kind: "definition", id: 1234 },
                },
              ],
              consumes: [
                {
                  kind: "document-mark",
                  probe: { key: DOC, sealed: { observedSince: 0, changedAt } },
                  expected: true,
                },
              ],
              footprint: [],
              target: { kind: "document", ...target },
            };
          }),
        probeConsumed: (fact) =>
          mark.pipe(
            Effect.map(
              (revision) =>
                fact.kind === "document-mark" &&
                "sealed" in fact.probe &&
                fact.probe.sealed.changedAt === revision,
            ),
          ),
        run: (requestId, step) =>
          step
            .native({
              key: "parameters.apply.op",
              sessionId: SESSION,
              target,
              body: {},
              requestId,
            })
            .pipe(Effect.map((answer) => ({ result: answer.outcome }))),
      };
      const queued = yield* Effect.forkChild(
        executeCommand(a, command, "stale", by, { id: "queued" }),
      );
      yield* settle(attemptRows(a, "queued").pipe(Effect.map((rows) => rows.length === 1)));
      expect(yield* attemptRows(a, "queued")).toMatchObject([
        { state: "pending", dispatchedMs: null },
      ]);
      yield* a.controls.revit.pushEvent(SESSION, sseSnapshot(1, 2, { event: "DocumentChanged" }));
      yield* settle(mark.pipe(Effect.map((revision) => revision === 2)));
      const sends = a.exchanges.length;
      yield* held.release();
      yield* Fiber.join(blocker);
      expect(yield* Fiber.join(queued)).toMatchObject({
        state: "failed",
        status: 409,
        notDispatched: true,
        refusal: { kind: "stale", consumed: [{ kind: "document-mark" }] },
      });
      expect(yield* attemptRows(a, "queued")).toMatchObject([
        { state: "refused", dispatchedMs: null },
      ]);
      expect(a.exchanges).toHaveLength(sends);
      expect(a.controls.revit.executionCount(SESSION, "stale")).toBe(0);
      const retry = yield* executeCommand(a, command, "fresh", by, { id: "retry" });
      expect(retry.state).toBe("succeeded");
      expect(a.controls.revit.executionCount(SESSION, "fresh")).toBe(1);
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

        const makeWriteCommand = (
          key: string,
          options: { readonly retire?: boolean; readonly useRecover?: boolean } = {},
        ): Command<
          { readonly rid: string },
          { readonly rid: string; readonly plan: CommandRetirementPlan | null }
        > => ({
          key,
          bind: (input) =>
            Effect.gen(function* () {
              const plan: CommandRetirementPlan | null = options.retire
                ? {
                    key: FAMILIES_WORK,
                    consumedAt: (yield* (yield* WorkRead).get(FAMILIES_WORK)).revision,
                    paths: [
                      ["cells", "a"],
                      ["cells", "b"],
                    ],
                  }
                : null;
              return {
                prepared: { rid: input.rid, plan },
                claims: [],
                consumes: [],
                footprint: [],
                target: { kind: "document", key: DOC, fence: FENCE },
                ...(plan && { retire: [plan] }),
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
              if (sent.outcome.kind === "unknown") return {};
              if (sent.outcome.kind !== "succeeded") {
                return yield* new Refused({
                  problem: `step.${sent.outcome.kind}`,
                  status: 500,
                  message: "step failed",
                });
              }
              return { result: sent.outcome.result };
            }),
          ...(options.useRecover && {
            recover: (prepared, recovery) =>
              Effect.gen(function* () {
                const read = yield* recovery.opState(SESSION, prepared.rid);
                if (read.outcome.kind !== "succeeded") {
                  return yield* new Refused({
                    problem: "recovery.unsettled",
                    status: 503,
                    message: "not settled yet",
                  });
                }
                return { result: read.outcome.result };
              }),
          }),
        });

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
        // stays honest `unknown`, then settles via `recover` + `reconcile()` once GET reports terminal `succeeded`!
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

        // Two-step Command with retirement plan + pause gate between step 1 and step 2.
        const makeTwoStepCommand = (
          pause: {
            readonly reached: Deferred.Deferred<void>;
            readonly resume: Deferred.Deferred<void>;
          },
          step2Problems: string[],
        ): Command<
          { readonly rids: readonly [string, string] },
          { readonly rids: readonly [string, string]; readonly plan: CommandRetirementPlan }
        > => ({
          key: "families.apply-two-step",
          bind: (input) =>
            Effect.gen(function* () {
              const rev = (yield* (yield* WorkRead).get(FAMILIES_WORK)).revision;
              const plan: CommandRetirementPlan = {
                key: FAMILIES_WORK,
                consumedAt: rev,
                paths: [
                  ["cells", "s1"],
                  ["cells", "s2"],
                ],
              };
              return {
                prepared: { rids: input.rids, plan },
                claims: [],
                consumes: [],
                footprint: [],
                target: { kind: "document", key: DOC, fence: FENCE },
                retire: [plan],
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
              return { result: [first.outcome.result, second.outcome.result] };
            }),
        });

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
    "Scenario 8: HeavyReadCache single-flight + stale latest + CheckpointHistory ?at= read-only & compare-now across two hosts",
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

        /* ── Part A: HeavyReadCache single-flight + stale `latest` + Host B isolation ── */
        const cacheA = Context.get(a.ctx, HeavyReadCache);
        const cacheB = Context.get(b.ctx, HeavyReadCache);
        const codec = jsonCacheCodec<{
          readonly host: string;
          readonly families: readonly string[];
        }>();
        const sharedKey1 = cacheKey(HEAVY_READ_KINDS.loadedFamilies, DOC, "rev:1");
        const newerKey2 = cacheKey(HEAVY_READ_KINDS.loadedFamilies, DOC, "rev:2");

        const computeStartedA = yield* Deferred.make<void>();
        const computeReleaseA = yield* Deferred.make<void>();
        let computeCountA = 0;
        let computeCountB = 0;

        const computeA = Effect.gen(function* () {
          computeCountA += 1;
          yield* Deferred.succeed(computeStartedA, undefined);
          yield* Deferred.await(computeReleaseA);
          return { host: "A", families: ["AHU-1", "VAV-2"] };
        });
        const computeB = Effect.sync(() => {
          computeCountB += 1;
          return { host: "B", families: ["RTU-9"] };
        });

        // Two concurrent callers on Host A share ONE flight; Host B computes independently for the same key!
        const flightA1 = yield* Effect.forkChild(cacheA.getOrCompute(sharedKey1, codec, computeA));
        yield* Deferred.await(computeStartedA);
        const flightA2 = yield* Effect.forkChild(cacheA.getOrCompute(sharedKey1, codec, computeA));
        const resB1 = yield* cacheB.getOrCompute(sharedKey1, codec, computeB);
        yield* Effect.yieldNow;

        expect(computeCountA).toBe(1);
        expect(computeCountB).toBe(1);
        expect(resB1.value).toEqual({ host: "B", families: ["RTU-9"] });
        expect(resB1.reused).toBe(false);

        yield* Deferred.succeed(computeReleaseA, undefined);
        const [resA1, resA2] = yield* Effect.all([Fiber.join(flightA1), Fiber.join(flightA2)]);
        expect(computeCountA).toBe(1);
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
            at: point.id,
          })
          .pipe(Effect.provideService(RequestIdentity, ownerIdA));
        expect(historicalAnswer).toEqual(liveBefore);
        expect(yield* Ref.get(liveReadCountA)).toBe(1);

        // Stored checkpoint also holds the sealed historical Work (`cfm: 400`).
        const sealedA = yield* historyA.at(point.id);
        expect(Option.isSome(sealedA)).toBe(true);
        if (Option.isSome(sealedA)) {
          expect(sealedA.value.work).toEqual([
            { key: ROOMS_WORK, revision: 1, doc: { rooms: [{ id: "r1", cfm: 400 }] } },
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
                at: point.id,
              })
              .pipe(Effect.provideService(RequestIdentity, ownerIdB)),
          ),
        ).toMatchObject({ status: 409, problem: "history.unavailable" });
        expect(yield* Ref.get(liveReadCountB)).toBe(0);
      }),
  );
});
