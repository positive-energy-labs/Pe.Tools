import { openCoreLayer } from "./open-work-routes.ts";
import {
  bindWork,
  SPACE_PROPOSALS_ROUTE,
  canonicalRouteInput,
  documentKeySchema,
  type Claim,
  type DocumentKey,
  type WorkKey,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import { workContentBytes, type SelectionOrigin } from "../src/selection/index.ts";
import type { HumanVia } from "../src/identity.ts";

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
import { ERROR_CODES, SSE_EVENT_TYPES } from "@positive-energy/sdk-client/protocol";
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
  defineCommand,
  identify,
  makeInProcDoor,
  querySpace,
  sha256Hex,
  valueHashOf,
  writer,
  writerFromContext,
  type Command,
  type RetirementCellSpec,
  type ContentAddress,
  type CorePorts,
  type CoreServices,
  type FleetEvent,
  type HomeEdit,
  type HostCoreOptions,
  type RequestIdentityValue,
  type RevitRoster,
  type RevitSessionRef,
  type SpaceCapture,
  type SpaceQueryInput,
  type SpaceRunnerRequest,
  type Verified,
  type Writer,
} from "../src/index.ts";
import { valueAt } from "../src/journal/json.ts";
import { defineRead } from "../src/reads/index.ts";
import { effectTest } from "./effect-test.ts";
import {
  createInMemoryTestLayer,
  makeDurableStorage,
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
  peDbSchema,
  type DurableStorage,
  type InMemoryHostControls,
} from "./in-memory-layer.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const DOC: DocumentKey = documentKeySchema.parse(
  "cloud:model-11111111-1111-1111-1111-111111111111",
);
const SESSION = "sess-1";
const FENCE = { incarnationId: "inc-1", openId: "1", keyEpoch: 0 };
const LINK_FENCE = { incarnationId: "inc-1", openId: "2", keyEpoch: 0 };
interface LoadedLink {
  readonly key: DocumentKey;
  readonly revision: number;
  readonly toHost?: ReadonlyArray<number>;
}
const FAMILIES_WORK: WorkKey = bindWork("families", DOC);
const ROOMS_WORK: WorkKey = bindWork("rooms", DOC);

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
    readonly openSequence?: number;
  },
) =>
  makeSseEvent(
    seq + 1,
    options?.event === "DocumentChanged" ? SSE_EVENT_TYPES.docChanged : SSE_EVENT_TYPES.docOpened,
    makeTrackedDoc({
      key: DOC,
      openIncarnationId: FENCE.incarnationId,
      openSequence: options?.openSequence ?? 1,
      revisionSequence: changeRevision,
      title: options?.title ?? "Hospital.rvt",
      isActive: true,
    }) as never,
  );

interface WireExchangeRecord {
  readonly sessionId: string;
  readonly method: string;
  readonly opName?: string;
  readonly requestId?: string;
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
  readonly durable?: DurableStorage;
  readonly wrapTransport?: (
    base: RevitTransport["Service"],
  ) => Effect.Effect<RevitTransport["Service"]>;
}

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
          listDocs: wrapped.listDocs,
          invokeOp: (sessionId, request) =>
            Effect.suspend(() => {
              exchanges.push({
                sessionId,
                method: "ops.invoke",
                opName: request.opName,
                requestId: request.requestId,
              });
              return wrapped.invokeOp(sessionId, request);
            }),
          getOp: (sessionId, requestId) =>
            Effect.suspend(() => {
              exchanges.push({ sessionId, method: "ops.get", requestId });
              return wrapped.getOp(sessionId, requestId);
            }),
          cancelOp: (sessionId, requestId, reason) =>
            Effect.suspend(() => {
              exchanges.push({ sessionId, method: "ops.cancel", requestId });
              return wrapped.cancelOp(sessionId, requestId, reason);
            }),
        });
      }),
    ).pipe(Layer.provide(memory.layer));

    const ports = Layer.mergeAll(memory.layer, observedTransport);
    const ctx: ComposedContext = yield* Layer.buildWithMemoMap(
      openCoreLayer(spec.core).pipe(Layer.provideMerge(ports)),
      memo,
      scope,
    );

    return { name: spec.name, ctx, controls: memory.controls, exchanges } satisfies ComposedHost;
  });

const bootTwoHosts = (specA: BootHostSpec, specB: BootHostSpec) =>
  Effect.gen(function* () {
    const memo = yield* Layer.makeMemoMap;
    const scope = yield* Scope.Scope;
    const buildOne = (spec: BootHostSpec) => bootHost(spec, memo, scope);

    const [a, b] = yield* Effect.all([buildOne(specA), buildOne(specB)], {
      concurrency: "unbounded",
    });

    expect(Context.get(a.ctx, AuthorityDb).incarnation).not.toBe(
      Context.get(b.ctx, AuthorityDb).incarnation,
    );
    expect(Context.get(a.ctx, ActionJournal) === Context.get(b.ctx, ActionJournal)).toBe(false);
    expect(Context.get(a.ctx, RevitFleet) === Context.get(b.ctx, RevitFleet)).toBe(false);
    expect(Context.get(a.ctx, ReadDoor) === Context.get(b.ctx, ReadDoor)).toBe(false);

    return { a, b };
  });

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

        expect(yield* expectTypeError(() => doorA.fetch(ownerA)("/pe/mcp"))).toMatch(
          /^TypeError: \/pe\/mcp is the outer MCP door/,
        );
        expect(
          yield* expectTypeError(() => doorB.fetch(ownerB)("/pe/mcp/session", { method: "POST" })),
        ).toMatch(/^TypeError: \/pe\/mcp is the outer MCP door/);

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

        let sawDocChangedA = false;
        for (let i = 0; i < 16 && !sawDocChangedA; i++) {
          const ev = yield* Queue.take(eventsA);
          if (ev.type === "document-changed" && ev.document.changeRevision === 2) {
            sawDocChangedA = true;
          }
        }
        expect(sawDocChangedA).toBe(true);
        for (let i = 0; i < 40; i++) yield* Effect.yieldNow;

        yield* Deferred.succeed(gatedReleaseA, undefined);
        const gatedAnswerA = yield* Fiber.join(gatedFiberA);
        expect(gatedEvaluationsA).toBe(2);
        expect(gatedAnswerA.value).toEqual({ eval: 2, text: '{"theme":"dark"}' });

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

  effectTest(
    "Scenario 2: Pre-admission bind refusals leave Host A untouched while Host B succeeds",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts({ name: "s2-host-a" }, { name: "s2-host-b" });
        yield* Effect.all([openDocument(a, 2101), openDocument(b, 2102)]);

        const writerA = yield* mintWriter(a, yield* identifyOn(a, OWNER));
        const writerB = yield* mintWriter(b, yield* identifyOn(b, OWNER));

        const makeBindRefusedCommand = (problem: RefusalCode) => {
          let runCalls = 0;
          const command: Command<{ readonly rid: string }, { readonly rid: string }> = {
            key: `doc.${problem}`,
            bind: () =>
              Effect.fail(
                new Refused({
                  next: { kind: "again" },
                  problem,
                  status: 409,
                  message: `Refused at bind (${problem}).`,
                }),
              ),
            run: (prepared, step) =>
              Effect.gen(function* () {
                runCalls += 1;
                const sent = yield* step.native({
                  key: `doc.${problem}.op`,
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
                  next: { kind: "internal" },
                  problem: "step.failed",
                  status: 500,
                  message: "expected success",
                });
              }
              return { result: sent.outcome.result };
            }),
        };

        const refusedA = makeBindRefusedCommand("stale-fence");
        const refusedB = makeBindRefusedCommand("target.missing");

        const [firstRefused, secondRefused, hostBReceipt] = yield* Effect.all(
          [
            refusalOf(
              executeCommand(a, refusedA.command, { rid: "refused-a-1" }, writerA, {
                id: "cmd-refused-a",
              }),
            ),
            refusalOf(
              executeCommand(a, refusedB.command, { rid: "refused-b-1" }, writerA, {
                id: "cmd-refused-b",
              }),
            ),
            executeCommand(b, normalCommand, { rid: "normal-b-1" }, writerB, {
              id: "cmd-normal-b",
            }),
          ],
          { concurrency: "unbounded" },
        );

        expect(firstRefused).toMatchObject({ status: 409, problem: "stale-fence" });
        expect(secondRefused).toMatchObject({ status: 409, problem: "target.missing" });
        expect(refusedA.getRunCalls()).toBe(0);
        expect(refusedB.getRunCalls()).toBe(0);
        expect(yield* countTable(a, peDbSchema.command)).toBe(0);
        expect(yield* countTable(a, peDbSchema.opAttempt)).toBe(0);
        expect(a.exchanges).toEqual([]);
        expect(a.controls.revit.executionCount(SESSION, "refused-a-1")).toBe(0);
        expect(a.controls.revit.executionCount(SESSION, "refused-b-1")).toBe(0);

        expect(hostBReceipt).toMatchObject({
          id: "cmd-normal-b",
          state: "succeeded",
          result: { echoedKey: "ducts.size.op" },
        });
        expect("basis" in hostBReceipt).toBe(false);
        expect(hostBRunCalls).toBe(1);
        expect(yield* countTable(b, peDbSchema.command)).toBe(1);
        expect(yield* countTable(b, peDbSchema.opAttempt)).toBe(1);
        expect(b.controls.revit.executionCount(SESSION, "normal-b-1")).toBe(1);
      }),
  );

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
                    next: { kind: "internal" },
                    problem: "domain.refused",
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

  effectTest(
    "Scenario 4: Mid-write RevitTransport disconnect + GET /op/:id recovery (Cases A & B) while Host B runs unaffected",
    () =>
      Effect.gen(function* () {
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
                  listDocs: base.listDocs,
                  cancelOp: base.cancelOp,
                  invokeOp: (sessionId, request) =>
                    Effect.gen(function* () {
                      const rid = request.requestId;

                      if (rid === "rec-case-a") {
                        countsA.caseAPosts += 1;
                        if (countsA.caseAPosts === 1) {
                          return yield* new TransportLost({ sessionId, sent: "uncertain" });
                        }
                        return makeOpEnvelope({
                          requestId: rid,
                          opName: request.opName,
                          verdict: "committed",
                          result: { caseA: "reposted-once-ok" },
                        });
                      }

                      if (rid === "rec-case-b1") {
                        countsA.caseB1Posts += 1;
                        caseB1RecoveredOnRevit = true;
                        caseB1SessionPresent = false;
                        return yield* new TransportLost({ sessionId, sent: "uncertain" });
                      }

                      if (rid === "rec-case-b2") {
                        countsA.caseB2Posts += 1;
                        caseB2IncarnationSwapped = true;
                        return yield* new TransportLost({ sessionId, sent: "uncertain" });
                      }

                      return yield* base.invokeOp(sessionId, request);
                    }),
                  getOp: (sessionId, requestId) =>
                    Effect.gen(function* () {
                      if (requestId === "rec-case-a") {
                        countsA.caseAGets += 1;
                        return makeOpEnvelope({
                          requestId: "rec-case-a",
                          opName: "op.unknown",
                          verdict: "rejected",
                          error: {
                            code: ERROR_CODES.OP_NOT_FOUND,
                            message: "Unknown request.",
                            retryable: false,
                          },
                        });
                      }

                      if (requestId === "rec-case-b1") {
                        countsA.caseB1Gets += 1;
                        if (!caseB1SessionPresent) {
                          return yield* new TransportLost({ sessionId, sent: "not-sent" });
                        }
                        return makeOpEnvelope({
                          requestId: "rec-case-b1",
                          opName: "write.b1.op",
                          verdict: caseB1RecoveredOnRevit ? "committed" : "running",
                          ...(caseB1RecoveredOnRevit
                            ? { result: { caseB1: "settled-after-reconnect" } }
                            : {}),
                        });
                      }

                      if (requestId === "rec-case-b2") {
                        countsA.caseB2Gets += 1;
                        if (!caseB2LateTerminalReady) {
                          return makeOpEnvelope({
                            requestId: "rec-case-b2",
                            opName: "op.unknown",
                            verdict: "rejected",
                            error: {
                              code: ERROR_CODES.OP_NOT_FOUND,
                              message: "Unknown request.",
                              retryable: false,
                            },
                          });
                        }
                        return makeOpEnvelope({
                          requestId: "rec-case-b2",
                          opName: "write.b2.op",
                          verdict: "committed",
                          result: { caseB2: "settled-without-repost" },
                        });
                      }

                      return yield* base.getOp(sessionId, requestId);
                    }),
                }),
              ),
          },
          { name: "s4-host-b" },
        );

        yield* a.controls.revit.addSession(baseSessionA);
        yield* settle(
          Effect.map(Context.get(a.ctx, RevitFleet).roster, (r) => r.documents.length === 1),
          a.controls.revit.pushEvent(SESSION, sseSnapshot(0, 1)),
        );
        yield* openDocument(b, 4202);

        const writerA = yield* mintWriter(a, yield* identifyOn(a, OWNER));
        const writerB = yield* mintWriter(b, yield* identifyOn(b, OWNER));

        yield* Context.get(a.ctx, WorkWrite).put(
          FAMILIES_WORK,
          { doc: { cells: { a: 1, b: 2 } }, expectedRevision: 0 },
          writerA,
        );

        const makeWriteCommand = (key: string, options: { readonly retire?: boolean } = {}) =>
          defineCommand<
            { readonly rid: string },
            { readonly rid: string; readonly edits: ReadonlyArray<RetirementCellSpec> }
          >(
            { key },
            {
              bind: (input) =>
                Effect.gen(function* () {
                  const edits = [];
                  if (options.retire) {
                    const { doc, revision } = yield* (yield* WorkRead).get(FAMILIES_WORK);
                    for (const name of ["a", "b"]) {
                      const path = ["cells", name];
                      edits.push({
                        work: FAMILIES_WORK,
                        consumedAt: revision,
                        path,
                        valueHash: valueHashOf(valueAt(doc, path)),
                        stepId: input.rid,
                      });
                    }
                  }
                  return {
                    retirementCells: edits,
                    prepared: { rid: input.rid, edits },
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
                  if (sent.outcome.kind === "unknown") return {};
                  if (sent.outcome.kind !== "succeeded") {
                    return yield* new Refused({
                      next: { kind: "again" },
                      problem: `step.${sent.outcome.kind}`,
                      status: 500,
                      message: "step failed",
                    });
                  }
                  yield* step.retire(prepared.edits, { kind: "op-attempt", stepId: sent.stepId });
                  return { result: sent.outcome.result };
                }),
              ...(options.retire && {
                recover: (prepared, recovery) =>
                  Effect.gen(function* () {
                    const read = yield* recovery.opState(SESSION, prepared.rid);
                    if (read.outcome.kind !== "succeeded") return {};
                    yield* recovery.retire(prepared.edits, {
                      kind: "op-attempt",
                      stepId: prepared.rid,
                    });
                    return { result: read.outcome.result };
                  }),
              }),
            },
          );

        const cmdCaseA = makeWriteCommand("write.a");
        const cmdCaseB1 = makeWriteCommand("write.b1", { retire: true });
        const cmdCaseB2 = makeWriteCommand("write.b2");
        const cmdHostB = makeWriteCommand("write.healthy-b");

        const [resA, resHealthyB1] = yield* Effect.all(
          [
            executeCommand(a, cmdCaseA, { rid: "rec-case-a" }, writerA, { id: "cmd-rec-a" }),
            executeCommand(b, cmdHostB, { rid: "healthy-b-1" }, writerB, { id: "cmd-healthy-b-1" }),
          ],
          { concurrency: "unbounded" },
        );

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

        const [parkedB1, resHealthyB2] = yield* Effect.all(
          [
            executeCommand(a, cmdCaseB1, { rid: "rec-case-b1" }, writerA, { id: "cmd-rec-b1" }),
            executeCommand(b, cmdHostB, { rid: "healthy-b-2" }, writerB, { id: "cmd-healthy-b-2" }),
          ],
          { concurrency: "unbounded" },
        );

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

        const journalA = Context.get(a.ctx, ActionJournal);
        yield* journalA.reconcile();
        expect((yield* attemptRows(a, "cmd-rec-b1"))[0]).toMatchObject({ state: "open" });
        expect(countsA.caseB1Posts).toBe(1);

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

        const [a1] = yield* homesA.apply([homeEdit(addrA, "alpha", null)], writerA);
        const [a2] = yield* homesA.apply([homeEdit(addrA, "beta", "alpha")], writerA);
        const [a3] = yield* homesA.apply([homeEdit(addrA, "alpha", "beta")], writerA);
        expect([a1!.seq, a2!.seq, a3!.seq]).toEqual([1, 2, 3]);

        const [b1] = yield* homesB.apply([homeEdit(addrB, "host-b-v1", null)], writerB);
        const [b2] = yield* homesB.apply([homeEdit(addrB, "host-b-v2", "host-b-v1")], writerB);
        expect([b1!.seq, b2!.seq]).toEqual([1, 2]);

        expect(yield* refusalOf(homesA.undo(1, writerA))).toMatchObject({
          status: 409,
          problem: "home.conflict",
        });
        expect(yield* refusalOf(homesA.undo(2, writerA))).toMatchObject({
          status: 409,
          problem: "home.conflict",
        });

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

        expect(yield* readHomeText(b, addrB)).toBe("host-b-v2");
        expect((yield* homesB.history(addrB)).map((w) => [w.seq, w.undoneBySeq])).toEqual([
          [1, null],
          [2, null],
        ]);
        expect(
          Exit.isFailure(yield* Effect.exit(Context.get(b.ctx, ContentStore).read(addrA))),
        ).toBe(true);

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

        expect(yield* refusalOf(identifyOn(a, GUEST, "tailnet"))).toMatchObject({
          status: 403,
          problem: "auth.guest",
        });
        expect(
          yield* refusalOf(
            identifyOn(a, agentPrincipal("guest", "th-guest", "tu-guest"), "tailnet"),
          ),
        ).toMatchObject({ status: 403, problem: "auth.guest" });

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

  effectTest(
    "Scenario 7: Live Stop cancellation (P-029 cancel-before-run + P-042 run-level Stop + Work/Homes refusal) on Host A leaves Host B's identical run uninterrupted",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts({ name: "s7-host-a" }, { name: "s7-host-b" });
        yield* Effect.all([openDocument(a, 7101), openDocument(b, 7102)]);

        const ownerWriterA = yield* mintWriter(a, yield* identifyOn(a, OWNER));
        const ownerWriterB = yield* mintWriter(b, yield* identifyOn(b, OWNER));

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

        const sharedPrincipal = agentPrincipal("owner", "t-shared", "u-1");
        const peaIdA = yield* identifyOn(a, sharedPrincipal);
        const peaIdB = yield* identifyOn(b, sharedPrincipal);
        const peaWriterA = yield* mintWriter(a, peaIdA);
        const peaWriterB = yield* mintWriter(b, peaIdB);

        const preStoppedIdA = yield* identifyOn(
          a,
          agentPrincipal("owner", "t-prestopped", "u-0", { stopRequested: true }),
        );
        expect(yield* refusalOf(mintWriter(a, preStoppedIdA))).toMatchObject({
          status: 409,
          problem: "run.stopped",
        });

        const makeTwoStepCommand = (
          pause: {
            readonly reached: Deferred.Deferred<void>;
            readonly resume: Deferred.Deferred<void>;
          },
          step2Problems: string[],
        ) =>
          defineCommand<
            { readonly rids: readonly [string, string] },
            {
              readonly edits: ReadonlyArray<RetirementCellSpec>;
              readonly rids: readonly [string, string];
            }
          >(
            { key: "families.apply-two-step" },
            {
              bind: (input) =>
                Effect.gen(function* () {
                  const { doc, revision } = yield* (yield* WorkRead).get(FAMILIES_WORK);
                  const edits = input.rids.map((stepId, index) => {
                    const path = ["cells", `s${index + 1}`];
                    return {
                      work: FAMILIES_WORK,
                      consumedAt: revision,
                      path,
                      valueHash: valueHashOf(valueAt(doc, path)),
                      stepId,
                    };
                  });
                  return {
                    retirementCells: edits,
                    prepared: { rids: input.rids, edits },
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
                      next: { kind: "again" },
                      problem: `step.${first.outcome.kind}`,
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
                      next: { kind: "again" },
                      problem: `step.${second.outcome.kind}`,
                      status: 500,
                      message: "step 2 failed",
                    });
                  }
                  for (const [index, cell] of prepared.edits.entries())
                    yield* step.retire([cell], {
                      kind: "op-attempt",
                      stepId: index === 0 ? first.stepId : second.stepId,
                    });
                  return { result: [first.outcome.result, second.outcome.result] };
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

        const queuedFiberA = yield* Effect.forkChild(
          executeCommand(a, singleStepCmd, { rid: "a-queued-2" }, peaWriterA, {
            id: "cmd-queued-a",
          }),
        );
        for (let i = 0; i < 15; i++) yield* Effect.yieldNow;
        expect(a.controls.revit.executionCount(SESSION, "a-queued-2")).toBe(0);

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

        yield* holdInflightA.release();
        yield* Deferred.succeed(pauseA.resume, undefined);
        yield* Deferred.succeed(pauseB.resume, undefined);

        const [twoStepResA, inflightResA, queuedResA, twoStepResB] = yield* Effect.all([
          Fiber.join(twoStepFiberA),
          Fiber.join(inflightFiberA),
          Fiber.join(queuedFiberA),
          Fiber.join(twoStepFiberB),
        ]);

        expect(inflightResA.state).toBe("cancelled");
        expect(queuedResA).toMatchObject({ state: "cancelled", notDispatched: true });
        expect(queuedResA.steps[0]).toMatchObject({ state: "cancelled", notDispatched: true });
        expect(a.controls.revit.executionCount(SESSION, "a-queued-2")).toBe(0);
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

        expect(Option.isNone(yield* cacheA.get(newerKey2, codec))).toBe(true);
        const staleLatestA = yield* cacheA.latest(HEAVY_READ_KINDS.loadedFamilies, DOC, codec);
        expect(Option.isSome(staleLatestA)).toBe(true);
        if (Option.isSome(staleLatestA)) {
          expect(staleLatestA.value.value).toEqual({ host: "A", families: ["AHU-1", "VAV-2"] });
          expect(staleLatestA.value.digest).toBe(sharedKey1.digest);
          expect(staleLatestA.value.digest).not.toBe(newerKey2.digest);
          expect(staleLatestA.value.reused).toBe(true);
        }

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

        const ownerIdA = yield* identifyOn(a, OWNER);
        const ownerIdB = yield* identifyOn(b, OWNER);
        const ownerWriterA = yield* mintWriter(a, ownerIdA);
        const userHomeA = yield* userHomeOf(a);
        const schedAddrA: ContentAddress = {
          tier: "user",
          homeId: userHomeA.homeId,
          relPath: "Settings/schedule.json",
        };

        yield* Context.get(a.ctx, WorkWrite).put(
          ROOMS_WORK,
          { doc: { rooms: [{ id: "r1", cfm: 400 }] }, expectedRevision: 0 },
          ownerWriterA,
        );
        yield* Context.get(a.ctx, HomesService).apply(
          [homeEdit(schedAddrA, '{"version":1}', null)],
          ownerWriterA,
        );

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

        yield* Context.get(a.ctx, WorkWrite).put(
          ROOMS_WORK,
          { doc: { rooms: [{ id: "r1", cfm: 999 }] }, expectedRevision: 1 },
          ownerWriterA,
        );
        yield* Context.get(a.ctx, HomesService).apply(
          [homeEdit(schedAddrA, '{"version":2}', '{"version":1}')],
          ownerWriterA,
        );

        const historicalAnswer = yield* readDoorA
          .value({
            read: "gate3.snapshot",
            args: { target: DOC, homeId: userHomeA.homeId },
            selection: savedAt(point.id),
          })
          .pipe(Effect.provideService(RequestIdentity, ownerIdA));
        expect(historicalAnswer).toEqual(liveBefore);
        expect(yield* Ref.get(liveReadCountA)).toBe(1);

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

const IDENTITY_16 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const LINK_DOC: DocumentKey = documentKeySchema.parse(
  "cloud:model-22222222-2222-2222-2222-222222222222",
);
const OTHER_DOC: DocumentKey = documentKeySchema.parse(
  "cloud:model-33333333-3333-3333-3333-333333333333",
);
const SPACE_BASIS = { key: DOC, source: DOC, fence: FENCE, revision: 9 };
const LINK_AT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 40, 0, 0, 1];
const LINK_LOADED: ReadonlyArray<LoadedLink> = [{ key: LINK_DOC, revision: 5 }];
const SEEN_OMISSION = {
  placement: { hostDocumentKey: DOC, linkUniqueId: "link-1" },
  subjectUniqueId: "duct-7",
  reason: "deferred",
};
const RECIPE = "c".repeat(64);

const box = ([minX, minY, minZ, maxX, maxY, maxZ]: ReadonlyArray<number>) => ({
  minX,
  minY,
  minZ,
  maxX,
  maxY,
  maxZ,
});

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
    Effect.provide(SpaceStagingInbox.unavailable),
    Effect.provideContext(host.ctx),
  );

const ROUTE_QUESTION = {
  kind: "route" as const,
  route: {
    corridor: [0, 0, 0, 1, 1, 1],
    from: { point: [0, 0.5, 0.5], direction: [1, 0, 0], leadFt: 0 },
    to: { point: [1, 0.5, 0.5], direction: [-1, 0, 0], leadFt: 0 },
    widthFt: 0.25,
    heightFt: 0.25,
    clearanceFt: 0,
    cellFt: 0.25,
    maxOptions: 1,
  },
};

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

        yield* withHost(spec, (host) =>
          Effect.gen(function* () {
            const owner = yield* identifyOn(host, OWNER);
            const history = Context.get(host.ctx, CheckpointHistory);
            const door = Context.get(host.ctx, ReadDoor);
            const atFirst = Option.getOrThrow(yield* history.at(first.id));
            const atSecond = Option.getOrThrow(yield* history.at(second.id));
            for (const view of [atFirst, atSecond]) {
              expect(view.gaps).toEqual([]);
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
            expect(atFirst.work).toEqual([{ ...consumed, doc: original }]);
            expect(atSecond.work).toEqual([{ ...captured, doc: edited }]);
            expect(atSecond.publications[0]!.inputs.work[0]!.revision).toBe(1);
            expect(Option.getOrThrow(yield* history.consumedWork(consumed))).toEqual(original);
            expect(Option.getOrThrow(yield* history.consumedWork(captured))).toEqual(edited);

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

            const before = asked.length;
            const outside = yield* askSpace(
              host,
              runner,
              { observationId: b.observationId, documentKey: DOC, question: ROUTE_QUESTION },
              pointA.id,
            );
            expect([outside.status, outside.gap?.kind]).toEqual(["gap", "outside-point"]);
            expect(asked.length).toBe(before);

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
            expect(Option.getOrThrow(yield* history.at(pointA.id)).observedThrough).toBe(
              trial.commitSeq,
            );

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

        yield* withHost(spec, (host) =>
          Effect.gen(function* () {
            const space = Context.get(host.ctx, SpaceObservations);
            const owner = yield* identifyOn(host, OWNER);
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
