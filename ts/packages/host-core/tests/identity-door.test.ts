import {
  callerSchema,
  documentKeySchema,
  type Caller,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type { HumanVia } from "../src/identity.ts";
/**
 * Gate 3 for `identity.ts`, `door.ts` and `compose.ts`: every case runs the real `hostCoreLayer`
 * (real `:memory:` SQLite, the real Fleet over the in-memory Revit wire) and real `HttpRouter`
 * routes. No mocks, no spies, and no global is touched: the door's "no network" proof is that it
 * answers for `http://pe.invalid`, a name that never resolves (RFC 6761), so any escape to
 * `globalThis.fetch` would fail instead of answering.
 */

import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Scope } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { describe, expect } from "vite-plus/test";
import { z } from "zod";
import {
  ContentStore,
  hostCoreLayer,
  identify,
  IN_PROC_BASE_URL,
  makeInProcDoor,
  RequestIdentity,
  writer,
  writerFromContext,
  type CoreServices,
  type HostCoreOptions,
  type RequestIdentityValue,
  type RevitSessionRef,
  type Verified,
} from "../src/index.ts";
import { defineRead } from "../src/reads/index.ts";
import {
  ActionJournal,
  CheckpointHistory,
  FeedDeps,
  HeavyReadCache,
  HomeRead,
  HomesService,
  ReadDoor,
  Refused,
  RevitFleet,
  RevitRead,
  RunRegistry,
  WorkRead,
  WorkWrite,
  type ReadR,
} from "../src/services.ts";
import { sha256Hex } from "../src/sha256.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer, type InMemoryHostControls } from "./in-memory-layer.ts";

/* ── Harness ───────────────────────────────────────────────────────────────────────────────── */

const encoder = new TextEncoder();
const DOC = documentKeySchema.parse("cloud:model-11111111-1111-1111-1111-111111111111");
const FENCE = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 };
const SESSION = "sess-1";
const familiesWork: WorkKey = { binding: "document", route: "families", target: DOC };

const revitSession = (sessionId: string): RevitSessionRef => ({
  sessionId,
  process: { id: 4242, startUtcUnixMs: 1_700_000_000_000, instanceId: `inst-${sessionId}` },
  year: 2026,
  sdkSessionId: null,
  buildStamp: null,
  selector: { lane: "test", serviceName: sessionId, sourceRoot: null, installedRoot: null },
});
const snapshot = (seq: number, changeRevision: number, event?: string, keyEpoch = 1) =>
  JSON.stringify({
    ...(event ? { event } : {}),
    incarnationId: FENCE.incarnationId,
    seq,
    documents: [
      {
        openId: FENCE.openId,
        key: DOC,
        source: DOC,
        fence: { ...FENCE, keyEpoch },
        title: "Hospital.rvt",
        isActive: true,
        changeRevision,
      },
    ],
  });

type CoreContext = Context.Context<CoreServices | ContentStore>;
interface Host {
  readonly ctx: CoreContext;
  readonly controls: InMemoryHostControls;
}

/** One host: the real `hostCoreLayer` over the in-memory ports, in the test's `Scope`. */
const bootCore = (name: string, options: HostCoreOptions = {}) =>
  Effect.gen(function* () {
    const memory = createInMemoryTestLayer({ serviceName: name });
    const ctx: CoreContext = yield* Layer.build(
      hostCoreLayer(options).pipe(Layer.provideMerge(memory.layer)),
    );
    return { ctx, controls: memory.controls } satisfies Host;
  });

/**
 * Lets background fibers run until `done` holds (bounded; dies loudly if it never does). `poke`
 * re-sends a signal each round: the in-memory ports publish to subscribers present at that moment,
 * and a daemon fiber forked at boot subscribes on its first run, not before the build returns.
 */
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
    return yield* Effect.die(new Error("condition never settled"));
  });

/** Puts one open document on the real Fleet's roster, through the Revit wire. */
const openDocument = (host: Host) =>
  Effect.gen(function* () {
    const fleet = Context.get(host.ctx, RevitFleet);
    yield* host.controls.revit.addSession(revitSession(SESSION));
    yield* settle(
      Effect.map(fleet.roster, (roster) => roster.documents.length === 1),
      host.controls.revit.pushEvent(SESSION, snapshot(0, 1)),
    );
  });

const problemOf = <A, R>(effect: Effect.Effect<A, Refused, R>) =>
  effect.pipe(
    Effect.match({
      onFailure: (refused) => `${refused.status} ${refused.problem}`,
      onSuccess: () => "ok",
    }),
  );

const identified = (host: Host, verified: Verified, via: HumanVia = "local") =>
  identify(verified, crypto.randomUUID(), via).pipe(Effect.provide(host.ctx));
const minted = (host: Host, id: RequestIdentityValue) => writer(id).pipe(Effect.provide(host.ctx));

const owner: Verified = { kind: "person", role: "owner" };
const client: Verified = { kind: "person", role: "client" };
const agent = (
  initiator: string,
  turn: string | null,
  extra: Partial<Extract<Verified, { kind: "agent" }>> = {},
): Verified =>
  ({
    kind: "agent",
    thread: "th-1",
    turn,
    stopRequested: false,
    ancestors: [],
    initiator: initiator as "owner",
    ...extra,
  }) as Verified;

const ductCmd = (stepId?: string) => ({
  key: "duct.size",
  bind: () =>
    Effect.succeed({
      prepared: null,
      claims: [],
      consumes: [],
      footprint: [],
      target: { kind: "document" as const, key: DOC, fence: FENCE },
    }),
  run: (_p: null, step: import("../src/services.ts").StepRunner) =>
    step
      .native({
        key: "duct.size",
        sessionId: SESSION,
        body: { n: 1 },
        target: { key: DOC, fence: FENCE },
        ...(stepId !== undefined ? { requestId: stepId } : {}),
      })
      .pipe(Effect.as({})),
});
const homeEdit = (host: Host, relPath: string, text: string) =>
  Effect.gen(function* () {
    const homes = yield* Context.get(host.ctx, ContentStore).homes.pipe(Effect.orDie);
    const user = homes.find((home) => home.tier === "user")!;
    return {
      at: { tier: user.tier, homeId: user.homeId, relPath },
      bytes: encoder.encode(text),
      expect: "any",
    } as const;
  });

/** Every mutator a read-only identity must never reach, each behind `writer(id)`. */
const everyWrite = (host: Host, id: RequestIdentityValue, tag: string) =>
  Effect.gen(function* () {
    const edit = yield* homeEdit(host, `Settings/${tag}.json`, "{}");
    const viaWriter = <A>(
      f: (by: Parameters<WorkWrite["Service"]["put"]>[2]) => Effect.Effect<A, Refused>,
    ) => problemOf(minted(host, id).pipe(Effect.flatMap(f)));
    return [
      yield* viaWriter((by) =>
        Context.get(host.ctx, ActionJournal)
          .execute(ductCmd(), { n: 1 }, by, {
            id: tag,
            target: { kind: "document", key: DOC, fence: FENCE },
            wait: false,
          })
          .pipe(Effect.provide(feedDepsSink), Effect.provide(host.ctx)),
      ),
      yield* viaWriter((by) =>
        Context.get(host.ctx, WorkWrite).put(
          familiesWork,
          { doc: { tag }, expectedRevision: 0 },
          by,
        ),
      ),
      yield* viaWriter((by) => Context.get(host.ctx, HomesService).apply([edit], by)),
    ];
  });
/** Nothing a refused write could have left behind is there. */
const nothingWritten = (host: Host, tag: string) =>
  Effect.gen(function* () {
    const edit = yield* homeEdit(host, `Settings/${tag}.json`, "{}");
    const receipts = yield* Context.get(host.ctx, ActionJournal)
      .read({ id: tag })
      .pipe(
        Effect.provideService(RequestIdentity, {
          requestId: "audit",
          caller: { kind: "human", via: "local" },
          readOnly: false,
        }),
      );
    const work = yield* Context.get(host.ctx, WorkRead)
      .get(familiesWork)
      .pipe(Effect.provide(feedDepsSink));
    const history = yield* Context.get(host.ctx, HomesService).history(edit.at);
    return { receipts: receipts.length, revision: work.revision, homeWrites: history.length };
  });
const feedDepsSink = Layer.succeed(FeedDeps, {
  record: () => Effect.void,
  consume: () => Effect.void,
});

/* ── 1. identity: the whole matrix ─────────────────────────────────────────────────────────── */

describe("identify + writer: every principal, fail-closed", () => {
  effectTest("rejected and unknown verdicts are 401 auth.rejected, never anonymous", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("id-rejected");
      expect(yield* problemOf(identified(host, { kind: "rejected" }))).toBe("401 auth.rejected");
      expect(yield* problemOf(identified(host, { kind: "forged" } as unknown as Verified))).toBe(
        "401 auth.rejected",
      );
    }),
  );

  effectTest("absent is the anonymous reader and cannot mint a Writer", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("id-absent");
      const id = yield* identified(host, { kind: "absent" });
      expect(id.caller).toEqual({ kind: "anonymous" });
      expect(id.readOnly).toBe(true);
      expect(yield* everyWrite(host, id, "absent-1")).toEqual(Array(3).fill("403 auth.read-only"));
      expect(yield* nothingWritten(host, "absent-1")).toEqual({
        receipts: 0,
        revision: 0,
        homeWrites: 0,
      });
    }),
  );

  effectTest("person: guest 403, client reads only, owner writes, unknown role reads only", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("id-person");
      yield* openDocument(host);
      expect(yield* problemOf(identified(host, { kind: "person", role: "guest" }))).toBe(
        "403 auth.guest",
      );

      const reader = yield* identified(
        host,
        { kind: "person", role: "client", login: "ana", device: "pad" },
        "tailnet",
      );
      expect(reader).toMatchObject({
        caller: { kind: "human", via: "tailnet", login: "ana", device: "pad" },
        readOnly: true,
      });
      // Reads work: the journal read and the Fleet roster both answer the client.
      const rows = yield* Context.get(host.ctx, ActionJournal)
        .read({})
        .pipe(Effect.provideService(RequestIdentity, reader));
      expect(rows).toEqual([]);
      expect((yield* Context.get(host.ctx, RevitFleet).roster).documents).toHaveLength(1);
      expect(yield* everyWrite(host, reader, "client-1")).toEqual(
        Array(3).fill("403 auth.read-only"),
      );
      expect(yield* nothingWritten(host, "client-1")).toEqual({
        receipts: 0,
        revision: 0,
        homeWrites: 0,
      });

      const unknownRole = yield* identified(host, {
        kind: "person",
        role: "admin" as "owner" | "client",
      });
      expect(unknownRole.readOnly).toBe(true);
      expect(yield* problemOf(minted(host, unknownRole))).toBe("403 auth.read-only");

      // `via` defaults to the loopback and labels only: an owner over the tailnet still writes.
      const local = yield* identified(host, owner);
      expect(local.caller).toEqual({ kind: "human", via: "local" });
      const remote = yield* identified(host, owner, "tailnet");
      expect(remote).toMatchObject({ caller: { kind: "human", via: "tailnet" }, readOnly: false });
      expect(yield* everyWrite(host, remote, "owner-1")).toEqual(["ok", "ok", "ok"]);
      const written = yield* nothingWritten(host, "owner-1");
      expect(written).toEqual({ receipts: 1, revision: 1, homeWrites: 1 });
    }),
  );

  effectTest("via is the measured transport: only a literal local is ever labelled local", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("id-via");
      const run = (...args: ReadonlyArray<unknown>) =>
        (identify as (...a: ReadonlyArray<unknown>) => ReturnType<typeof identify>)(...args).pipe(
          Effect.provide(host.ctx),
        );
      expect(yield* run({ kind: "person", role: "owner" }, "req", "tailnet")).toMatchObject({
        caller: { kind: "human", via: "tailnet" },
        readOnly: false,
      });
      expect(yield* run({ kind: "person", role: "client" }, "req", "tailnet")).toMatchObject({
        caller: { kind: "human", via: "tailnet" },
        readOnly: true,
      });
      // An untyped shell that omits `via`, or passes one this build does not know, fails closed.
      for (const args of [[], [undefined], ["remote"], ["LOCAL"], [{ via: "local" }]]) {
        const id = yield* run({ kind: "person", role: "owner" }, "req", ...args);
        expect(id.caller, JSON.stringify(args)).toEqual({ kind: "human", via: "tailnet" });
      }
      for (const via of ["local", "lan", "ssh", "cli"] as const)
        expect((yield* run({ kind: "person", role: "owner" }, "req", via)).caller).toEqual({
          kind: "human",
          via,
        });
    }),
  );

  effectTest("agent: guest 403; client and unknown initiators are read-only MCP clients", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("id-agent-client");
      expect(yield* problemOf(identified(host, agent("guest", "tu-1")))).toBe("403 auth.guest");

      for (const initiator of ["client", "admin"]) {
        const inTurn = yield* identified(host, agent(initiator, "tu-1"));
        expect(inTurn).toMatchObject({
          caller: { kind: "external-mcp", context: "t3:client:th-1:tu-1", label: "t3-client" },
          readOnly: true,
        });
        const between = yield* identified(host, agent(initiator, null));
        expect(between.caller).toEqual({
          kind: "external-mcp",
          context: "t3:client:th-1",
          label: "t3-client",
        });
        expect(yield* everyWrite(host, inTurn, `mcp-${initiator}`)).toEqual(
          Array(3).fill("403 auth.read-only"),
        );
      }
      // A client turn never registered a Pea run: the same turn as Pea is still unknown here.
      const runs = Context.get(host.ctx, RunRegistry);
      const asPea: Caller = {
        kind: "pea",
        context: "t3:th-1:tu-1",
        thread: "th-1",
        run: { thread: "th-1", turn: "tu-1" },
      };
      expect(yield* problemOf(runs.assertRunAdmission(asPea))).toBe("409 run.closed");
    }),
  );

  effectTest("agent owner: between turns reads and is refused run.none; a live turn writes", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("id-agent-owner");
      const between = yield* identified(host, agent("owner", null));
      expect(between).toMatchObject({
        caller: { kind: "pea", context: "t3:th-1", thread: "th-1" },
        readOnly: false,
      });
      expect("run" in between.caller).toBe(false);
      const rows = yield* Context.get(host.ctx, ActionJournal)
        .read({})
        .pipe(Effect.provideService(RequestIdentity, between));
      expect(rows).toEqual([]);
      expect(yield* problemOf(minted(host, between))).toBe("403 run.none");

      // `open` runs before `identify` returns: the turn admits with no other step.
      const live = yield* identified(host, agent("owner", "tu-1"));
      expect(live.caller).toEqual({
        kind: "pea",
        context: "t3:th-1:tu-1",
        thread: "th-1",
        run: { thread: "th-1", turn: "tu-1" },
        root: { thread: "th-1", turn: "tu-1" },
      });
      const by = yield* minted(host, live);
      const put = yield* Context.get(host.ctx, WorkWrite).put(
        familiesWork,
        { doc: { by: "pea" }, expectedRevision: 0 },
        by,
      );
      expect(put.revision).toBe(1);
    }),
  );

  effectTest("only the current attested owner call carries origin, and Stop wins", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("id-agent-origin");
      const attested = { initiatingLocalOwner: true } as const;
      const ownerCall = agent("owner", "live", attested);
      const first = yield* identified(host, ownerCall);
      expect(first.localOwner).toBe(true);
      expect(first.caller).not.toHaveProperty("localOwner");
      expect(yield* minted(host, first)).not.toHaveProperty("localOwner");
      for (const next of [
        agent("owner", "live"),
        agent("owner", null, attested),
        agent("client", "live", attested),
        agent("owner", "live", { initiatingLocalOwner: "true" as unknown as true }),
      ])
        expect((yield* identified(host, next)).localOwner).toBeUndefined();
      expect((yield* identified(host, ownerCall, "tailnet")).localOwner).toBeUndefined();
      expect((yield* identified(host, ownerCall)).localOwner).toBe(true);
      const registry = Context.get(host.ctx, RunRegistry);
      yield* registry.apply({ type: "ended", reason: "completed", thread: "th-1", turn: "live" });
      expect((yield* identified(host, ownerCall)).localOwner).toBeUndefined();
      const root = { thread: "parent", turn: "original" };
      yield* registry.apply({ type: "stop-requested", ...root });
      const child = agent("owner", "child", { ...attested, ancestors: [root] });
      expect((yield* identified(host, child)).localOwner).toBeUndefined();
    }),
  );

  effectTest("agent owner: Stop already asked at verify opens the run stopped", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("id-agent-stopped");
      const stopped = yield* identified(
        host,
        agent("owner", "tu-1", { stopRequested: true, initiatingLocalOwner: true }),
      );
      expect(stopped.localOwner).toBeUndefined();
      expect(stopped.readOnly).toBe(false);
      expect(yield* problemOf(minted(host, stopped))).toBe("409 run.stopped");
    }),
  );

  effectTest("agent owner subagent: root is the last ancestor; stopping it refuses the child", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("id-agent-subagent");
      const root = { thread: "th-root", turn: "tu-root" };
      const parent = { thread: "th-parent", turn: "tu-parent" };
      // Root opens by its own door crossing first, as T3 does.
      yield* identified(host, { ...agent("owner", root.turn), thread: root.thread } as Verified);
      const child = yield* identified(
        host,
        agent("owner", "tu-child", {
          // Extra keys a verifier carries must not ride into the strict `Caller` run refs.
          ancestors: [parent, { ...root, pid: 7 } as typeof root],
        }),
      );
      expect(child.caller).toEqual({
        kind: "pea",
        context: "t3:th-1:tu-child",
        thread: "th-1",
        run: { thread: "th-1", turn: "tu-child" },
        root,
      });
      expect(callerSchema.safeParse(child.caller).success).toBe(true);
      expect(yield* problemOf(minted(host, child))).toBe("ok");

      // Stop on the root arrives on the verifier's lifecycle stream, as in production.
      yield* settle(
        Effect.map(problemOf(minted(host, child)), (p) => p === "409 run.stopped"),
        host.controls.principal.emitRun({ type: "stop-requested", ...root }),
      );
      expect(yield* problemOf(minted(host, child))).toBe("409 run.stopped");
    }),
  );

  effectTest("writer: read-only wins before run admission; the brand is a frozen copy", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("id-writer");
      // A Pea with no run would be `run.none`; read-only must refuse first, without the registry.
      const readOnlyPea: RequestIdentityValue = {
        requestId: "r-1",
        caller: { kind: "pea", context: "t3:th-9", thread: "th-9" },
        readOnly: true,
      };
      expect(yield* problemOf(minted(host, readOnlyPea))).toBe("403 auth.read-only");
      // Only a literal `false` writes: a missing flag (an untyped caller) reads only.
      const unflagged = { requestId: "r-2", caller: { kind: "human", via: "local" } };
      expect(yield* problemOf(minted(host, unflagged as unknown as RequestIdentityValue))).toBe(
        "403 auth.read-only",
      );

      const id = yield* identified(host, owner);
      expect(Object.isFrozen(id)).toBe(true);
      expect(Object.isFrozen(id.caller)).toBe(true);
      const by = yield* minted(host, id);
      expect(by).not.toBe(id);
      expect(Object.isFrozen(by)).toBe(true);
      expect(by).toEqual({ requestId: id.requestId, caller: id.caller, readOnly: false });

      // `writerFromContext` reads the fiber's identity, so each request mints from its own.
      const fromContext = (value: RequestIdentityValue) =>
        problemOf(
          writerFromContext.pipe(
            Effect.provideService(RequestIdentity, value),
            Effect.provide(host.ctx),
          ),
        );
      expect(yield* fromContext(id)).toBe("ok");
      expect(yield* fromContext(yield* identified(host, client))).toBe("403 auth.read-only");
    }),
  );
});

/* ── 2. door: in-process, per-request identity, no loopback ────────────────────────────────── */

const refusedResponse = (refused: Refused) =>
  HttpServerResponse.jsonUnsafe({ problem: refused.problem }, { status: refused.status });

/**
 * `GET /pe/whoami` reports the identity it saw before and after a gate the test holds, so two
 * requests are provably in flight together. `POST /pe/work` writes Work under the request's own
 * identity. `GET /pe/homes` stands in for the declared `homes.get` route the typed client calls.
 */
const probeRoutes = (arrived: Queue.Queue<string>, gate: Deferred.Deferred<void>) =>
  Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/pe/whoami",
      Effect.gen(function* () {
        const before = yield* RequestIdentity;
        const request = yield* HttpServerRequest.HttpServerRequest;
        yield* Queue.offer(arrived, before.requestId);
        yield* Deferred.await(gate);
        const after = yield* RequestIdentity;
        return HttpServerResponse.jsonUnsafe({
          before: before.requestId,
          after: after.requestId,
          caller: after.caller,
          url: (request.source as Request).url,
          probe: request.headers["x-probe"] ?? null,
        });
      }),
    ),
    HttpRouter.add(
      "POST",
      "/pe/work",
      Effect.gen(function* () {
        const body = (yield* Effect.orDie((yield* HttpServerRequest.HttpServerRequest).json)) as {
          readonly revision: number;
        };
        const by = yield* writerFromContext;
        const stored = yield* (yield* WorkWrite).put(
          familiesWork,
          { doc: { body }, expectedRevision: body.revision },
          by,
        );
        return HttpServerResponse.jsonUnsafe({ revision: stored.revision });
      }).pipe(Effect.catchTag("Refused", (refused) => Effect.succeed(refusedResponse(refused)))),
    ),
    HttpRouter.add(
      "GET",
      "/pe/homes",
      Effect.gen(function* () {
        const id = yield* RequestIdentity;
        const request = yield* HttpServerRequest.HttpServerRequest;
        return HttpServerResponse.jsonUnsafe({
          requestId: id.requestId,
          url: (request.source as Request).url,
        });
      }),
    ),
    HttpRouter.add(
      "POST",
      "/pe/echo",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const text = yield* Effect.orDie(request.text);
        return HttpServerResponse.jsonUnsafe({
          method: request.method,
          text,
          type: request.headers["content-type"] ?? null,
          source: request.source === sourceProbe.current,
        });
      }),
    ),
  );
/** The exact `Request` object the test handed the door, to prove it reached the route unserialized. */
const sourceProbe: { current: unknown } = { current: undefined };

const json = (response: Response) =>
  Effect.promise(() => response.json() as Promise<Record<string, unknown>>);
const call = (promise: () => Promise<Response>) => Effect.promise(promise);
const rejection = (promise: () => Promise<unknown>) =>
  Effect.promise(() =>
    promise().then(
      () => "resolved",
      (error: unknown) => (error instanceof TypeError ? `TypeError: ${error.message}` : "other"),
    ),
  );

describe("makeInProcDoor: the routes run in-process under each request's own identity", () => {
  effectTest("two concurrent requests never see each other's identity; writes follow it", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("door-isolation");
      const arrived = yield* Queue.unbounded<string>();
      const gate = yield* Deferred.make<void>();
      const door = yield* makeInProcDoor(probeRoutes(arrived, gate)).pipe(Effect.provide(host.ctx));
      const ownerId = yield* identified(host, owner);
      const clientId = yield* identified(host, client);

      const ownerCall = yield* Effect.forkChild(
        call(() => door.fetch(ownerId)("/pe/whoami")).pipe(Effect.flatMap(json)),
      );
      const clientCall = yield* Effect.forkChild(
        call(() =>
          door.client(clientId).response("homes.get", { params: undefined, query: {} }),
        ).pipe(
          Effect.andThen(
            call(() => door.handle(new Request(`${IN_PROC_BASE_URL}/pe/whoami`), clientId)),
          ),
          Effect.flatMap(json),
        ),
      );
      // Both requests are inside the route at once before either may continue.
      const seen = [yield* Queue.take(arrived), yield* Queue.take(arrived)];
      expect(seen.sort()).toEqual([ownerId.requestId, clientId.requestId].sort());
      yield* Deferred.succeed(gate, undefined);
      const [ownerSaw, clientSaw] = [yield* Fiber.join(ownerCall), yield* Fiber.join(clientCall)];
      expect(ownerSaw).toMatchObject({
        before: ownerId.requestId,
        after: ownerId.requestId,
        caller: ownerId.caller,
        url: `${IN_PROC_BASE_URL}/pe/whoami`,
      });
      expect(clientSaw).toMatchObject({
        before: clientId.requestId,
        after: clientId.requestId,
        caller: clientId.caller,
      });

      // Concurrent writes: the owner's lands on the same journal the host serves, the client's is
      // refused, whatever order they finish in.
      const post = (id: RequestIdentityValue, revision: number) =>
        call(() =>
          door.fetch(id)("/pe/work", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ revision }),
          }),
        ).pipe(
          Effect.flatMap((response) =>
            Effect.map(json(response), (body) => [response.status, body] as const),
          ),
        );
      const [ownerWrite, clientWrite] = yield* Effect.all([post(ownerId, 0), post(clientId, 0)], {
        concurrency: "unbounded",
      });
      expect(ownerWrite).toEqual([200, { revision: 1 }]);
      expect(clientWrite).toEqual([403, { problem: "auth.read-only" }]);
      // The route wrote through the caller's own `WorkWrite`: the host's `WorkRead` sees it.
      const stored = yield* Context.get(host.ctx, WorkRead)
        .get(familiesWork)
        .pipe(Effect.provide(feedDepsSink));
      expect(stored.revision).toBe(1);
    }),
  );

  effectTest("the typed client and fetch reach the routes at pe.invalid, never the network", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("door-client");
      const gate = yield* Deferred.make<void>();
      yield* Deferred.succeed(gate, undefined);
      const door = yield* makeInProcDoor(probeRoutes(yield* Queue.unbounded<string>(), gate)).pipe(
        Effect.provide(host.ctx),
      );
      const id = yield* identified(host, owner);

      // `pe.invalid` cannot resolve: a 200 here was answered in this process.
      const typed = yield* call(() =>
        door.client(id).response("homes.get", { params: undefined, query: {} }),
      );
      expect(typed.status).toBe(200);
      expect(yield* json(typed)).toEqual({
        requestId: id.requestId,
        url: `${IN_PROC_BASE_URL}/pe/homes`,
      });

      const fetch = door.fetch(id);
      // Relative paths with and without a slash, URL objects, query strings and headers.
      for (const input of [
        "/pe/whoami?x=1",
        "pe/whoami?x=1",
        new URL("/pe/whoami?x=1", IN_PROC_BASE_URL),
      ]) {
        const body = yield* json(yield* call(() => fetch(input, { headers: { "x-probe": "p" } })));
        expect(body).toMatchObject({ url: `${IN_PROC_BASE_URL}/pe/whoami?x=1`, probe: "p" });
      }
      // A `Request` with no init reaches the route as the very same object (never re-serialized);
      // with an init, the init's method, headers and body win.
      const original = new Request(`${IN_PROC_BASE_URL}/pe/echo`, {
        method: "POST",
        body: "first",
        headers: { "content-type": "text/plain" },
      });
      sourceProbe.current = original;
      expect(yield* json(yield* call(() => fetch(original)))).toEqual({
        method: "POST",
        text: "first",
        type: "text/plain",
        source: true,
      });
      const overridden = yield* json(
        yield* call(() =>
          fetch(new Request(`${IN_PROC_BASE_URL}/pe/echo`, { method: "PUT", body: "first" }), {
            method: "POST",
            body: "second",
            headers: { "content-type": "application/x-probe" },
          }),
        ),
      );
      expect(overridden).toEqual({
        method: "POST",
        text: "second",
        type: "application/x-probe",
        source: false,
      });

      // Another origin is refused before dispatch, as `fetch` refuses: a `TypeError`.
      for (const foreign of ["http://127.0.0.1:4321/pe/whoami", "https://example.com/pe/whoami"])
        expect(yield* rejection(() => fetch(foreign))).toMatch(/^TypeError: .*pe\.invalid/);
      expect(
        yield* rejection(() => door.handle(new Request("http://127.0.0.1/pe/whoami"), id)),
      ).toMatch(/^TypeError/);
    }),
  );

  effectTest("/pe/mcp is the outer door: a tool reaches Pe through door.client, never back", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("door-mcp");
      const gate = yield* Deferred.make<void>();
      yield* Deferred.succeed(gate, undefined);
      const door = yield* makeInProcDoor(probeRoutes(yield* Queue.unbounded<string>(), gate)).pipe(
        Effect.provide(host.ctx),
      );
      const id = yield* identified(host, agent("owner", "tu-1"));

      // The door refuses its own outer door, so no tool can recurse into an MCP session.
      for (const path of ["/pe/mcp", "/pe/mcp/session", `${IN_PROC_BASE_URL}/pe/mcp`])
        expect(yield* rejection(() => door.fetch(id)(path, { method: "POST" }))).toMatch(
          /^TypeError: \/pe\/mcp is the outer MCP door/,
        );
      // A sibling path is just an unknown route, not a refusal.
      expect((yield* call(() => door.fetch(id)("/pe/mcpx"))).status).toBe(404);

      // The shell's own server mounts `/pe/mcp` outside the door; its tool calls the door.
      const shell = HttpRouter.toWebHandler(
        HttpRouter.add(
          "POST",
          "/pe/mcp",
          Effect.gen(function* () {
            const caller = yield* RequestIdentity;
            const inner = yield* Effect.promise(() =>
              door.client(caller).response("homes.get", { params: undefined, query: {} }),
            );
            return HttpServerResponse.jsonUnsafe({
              status: inner.status,
              inner: yield* Effect.promise(() => inner.json()),
            });
          }),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => shell.dispose()));
      const answer = yield* call(() =>
        (shell.handler as (r: Request, c: Context.Context<RequestIdentity>) => Promise<Response>)(
          new Request("http://shell.invalid/pe/mcp", { method: "POST" }),
          Context.make(RequestIdentity, id),
        ),
      );
      expect(yield* json(answer)).toEqual({
        status: 200,
        inner: { requestId: id.requestId, url: `${IN_PROC_BASE_URL}/pe/homes` },
      });
    }),
  );

  effectTest("the door lives in its Scope; a route layer that fails to build fails the door", () =>
    Effect.gen(function* () {
      const host = yield* bootCore("door-scope");
      const gate = yield* Deferred.make<void>();
      yield* Deferred.succeed(gate, undefined);
      const scope = yield* Scope.make();
      const door = yield* makeInProcDoor(probeRoutes(yield* Queue.unbounded<string>(), gate)).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provide(host.ctx),
      );
      const id = yield* identified(host, owner);
      expect((yield* call(() => door.fetch(id)("/pe/homes"))).status).toBe(200);
      yield* Scope.close(scope, Exit.void);
      expect(yield* rejection(() => door.fetch(id)("/pe/homes"))).toBe(
        "TypeError: The in-process Pe door is closed.",
      );

      const broken = new Refused({ problem: "routes.broken", status: 500, message: "no" });
      const failed = yield* makeInProcDoor(Layer.effectDiscard(Effect.fail(broken))).pipe(
        Effect.flip,
      );
      expect(failed).toBe(broken);
    }),
  );
});

/* ── 3. hostCoreLayer: complete, live, and one host per call ──────────────────────────────── */

describe("hostCoreLayer: every service, its live wiring, and two hosts in one process", () => {
  effectTest("two hosts through ONE memo map share no service instance", () =>
    Effect.gen(function* () {
      const memo = yield* Layer.makeMemoMap;
      const scope = yield* Scope.Scope;
      const build = (name: string) =>
        Layer.buildWithMemoMap(
          hostCoreLayer().pipe(
            Layer.provideMerge(createInMemoryTestLayer({ serviceName: name }).layer),
          ),
          memo,
          scope,
        );
      const [a, b] = yield* Effect.all([build("host-a"), build("host-b")], {
        concurrency: "unbounded",
      });
      const tags = [
        RevitFleet,
        RevitRead,
        ActionJournal,
        RunRegistry,
        WorkRead,
        WorkWrite,
        HeavyReadCache,
        CheckpointHistory,
        ReadDoor,
        HomesService,
        HomeRead,
      ] as const;
      for (const tag of tags) {
        const [fromA, fromB] = [Context.get(a, tag as never), Context.get(b, tag as never)];
        expect(fromA, tag.key).toBeDefined();
        expect(fromA === fromB, `${tag.key} is shared between hosts`).toBe(false);
      }
    }),
  );

  effectTest("Stop on host A cancels A's run and action; B's same-named run keeps going", () =>
    Effect.gen(function* () {
      const [a, b] = yield* Effect.all([bootCore("stop-a"), bootCore("stop-b")], {
        concurrency: "unbounded",
      });
      yield* Effect.all([openDocument(a), openDocument(b)]);
      const verified = agent("owner", "tu-1");
      const start = (host: Host, actionId: string) =>
        Effect.gen(function* () {
          const id = yield* identified(host, verified);
          const by = yield* minted(host, id);
          const journal = Context.get(host.ctx, ActionJournal);
          const stepId = `${actionId}-step`;
          const held = yield* host.controls.revit.holdOp(stepId);
          yield* journal
            .execute(ductCmd(stepId), { n: 1 }, by, {
              id: actionId,
              target: { kind: "document", key: DOC, fence: FENCE },
              wait: false,
            })
            .pipe(Effect.provide(feedDepsSink), Effect.provide(host.ctx));
          yield* Deferred.await(held.started);
          return { id, held, wait: yield* Effect.forkChild(journal.wait(actionId)) };
        });
      const onA = yield* start(a, "act-1");
      const onB = yield* start(b, "act-1");

      // The lifecycle event reaches A's registry with no call from here: `hostCoreLayer` wired it.
      yield* settle(
        Effect.map(problemOf(minted(a, onA.id)), (p) => p === "409 run.stopped"),
        a.controls.principal.emitRun({ type: "stop-requested", thread: "th-1", turn: "tu-1" }),
      );
      yield* onA.held.release();
      expect((yield* Fiber.join(onA.wait)).state).toBe("cancelled");

      // B never heard of A's Stop: its run still writes and its action completes.
      expect(yield* problemOf(minted(b, onB.id))).toBe("ok");
      const stillRunning = yield* Context.get(b.ctx, ActionJournal)
        .read({ id: "act-1" })
        .pipe(Effect.provideService(RequestIdentity, onB.id));
      expect(stillRunning.map((row) => row.state)).toEqual(["running"]);
      yield* onB.held.release({ verdict: "ok" });
      expect((yield* Fiber.join(onB.wait)).state).toBe("succeeded");
    }),
  );

  effectTest("every core service resolves and runs from one hostCoreLayer", () =>
    Effect.gen(function* () {
      const probe = defineRead({
        key: "probe.work",
        input: z.object({}),
        run: () =>
          Effect.gen(function* () {
            const work = yield* (yield* WorkRead).get(familiesWork);
            const documents = yield* (yield* RevitRead).documents;
            return { revision: work.revision, documents: documents.length };
          }),
      });
      const host = yield* bootCore("all-services", { reads: [probe] });
      yield* openDocument(host);
      const id = yield* identified(host, owner);
      const by = yield* minted(host, id);
      yield* Context.get(host.ctx, WorkWrite).put(
        familiesWork,
        { doc: { n: 1 }, expectedRevision: 0 },
        by,
      );
      const read = yield* Context.get(host.ctx, ReadDoor)
        .value({ read: "probe.work", args: {} })
        .pipe(Effect.provideService(RequestIdentity, id));
      expect(read).toMatchObject({ value: { revision: 1, documents: 1 } });

      const edit = yield* homeEdit(host, "Settings/all.json", '{"a":1}');
      const [write] = yield* Context.get(host.ctx, HomesService).apply([edit], by);
      expect(write!.sha256).toBe(sha256Hex(encoder.encode('{"a":1}')));
      const file = yield* Context.get(host.ctx, HomeRead)
        .file(edit.at)
        .pipe(Effect.provide(feedDepsSink));
      expect(Option.isSome(file)).toBe(true);

      const codec = {
        encode: (value: number) => encoder.encode(String(value)),
        decode: (bytes: Uint8Array) => Number(new TextDecoder().decode(bytes)),
      };
      const key = { kind: "probe", scope: "s", digest: sha256Hex("k") };
      const cached = yield* Context.get(host.ctx, HeavyReadCache).put(key, codec, 42);
      expect(cached.value).toBe(42);
      const point = yield* Context.get(host.ctx, CheckpointHistory).record(DOC, {
        kind: "captured",
      });
      expect((yield* Context.get(host.ctx, CheckpointHistory).list(DOC)).map((p) => p.id)).toEqual([
        point.id,
      ]);
      const receipt = yield* Context.get(host.ctx, ActionJournal)
        .execute(ductCmd(), { n: 1 }, by, {
          id: "all-1",
          target: { kind: "document", key: DOC, fence: FENCE },
          wait: false,
        })
        .pipe(Effect.provide(feedDepsSink), Effect.provide(host.ctx));
      expect(receipt.state).toBe("running");
      yield* Context.get(host.ctx, ActionJournal).cancel("all-1", by);
      expect((yield* Context.get(host.ctx, RevitFleet).roster).documents).toHaveLength(1);
    }),
  );

  effectTest("Revit and content changes move the read clock: a read they cross re-reads", () =>
    Effect.gen(function* () {
      /** A read that touches its deps, then waits at a gate the test opens. */
      const gated = (
        key: string,
        touch: (homeId: string) => Effect.Effect<unknown, Refused, ReadR>,
      ) =>
        Effect.gen(function* () {
          const probe = {
            key,
            evaluations: 0,
            started: yield* Deferred.make<void>(),
            gate: yield* Deferred.make<void>(),
          };
          const read = defineRead({
            key,
            input: z.object({ homeId: z.string() }),
            run: ({ homeId }) =>
              Effect.gen(function* () {
                probe.evaluations += 1;
                yield* touch(homeId);
                yield* Deferred.succeed(probe.started, undefined);
                yield* Deferred.await(probe.gate);
                return probe.evaluations;
              }),
          });
          return { probe, read };
        });
      const file = (relPath: string) => (homeId: string) =>
        Effect.gen(function* () {
          return yield* (yield* HomeRead).file({ tier: "user", homeId, relPath });
        });
      const list = (relPath: string) => (homeId: string) =>
        Effect.gen(function* () {
          return yield* (yield* HomeRead).list({ tier: "user", homeId, relPath });
        });
      const probes = {
        file: yield* gated("probe.file", file("Settings/x.json")),
        unrelated: yield* gated("probe.unrelated", file("Settings/x.json")),
        root: yield* gated("probe.root", list("")),
        directory: yield* gated("probe.directory", list("Settings")),
        inventory: yield* gated("probe.inventory", () =>
          Effect.gen(function* () {
            return yield* (yield* RevitRead).documents;
          }),
        ),
        document: yield* gated("probe.document", () =>
          Effect.gen(function* () {
            return yield* (yield* HomeRead).projectHome(DOC);
          }),
        ),
        opened: yield* gated("probe.document-opened", () =>
          Effect.gen(function* () {
            return yield* (yield* HomeRead).projectHome(DOC);
          }),
        ),
        reopened: yield* gated("probe.document-reopened", () =>
          Effect.gen(function* () {
            return yield* (yield* HomeRead).projectHome(DOC);
          }),
        ),
        touched: yield* gated("probe.document-touched", () =>
          Effect.gen(function* () {
            return yield* (yield* HomeRead).projectHome(DOC);
          }),
        ),
        closed: yield* gated("probe.document-closed", () =>
          Effect.gen(function* () {
            return yield* (yield* HomeRead).projectHome(DOC);
          }),
        ),
      };
      const host = yield* bootCore("clock", {
        reads: Object.values(probes).map((entry) => entry.read),
      });
      const id = yield* identified(host, owner);
      const homes = yield* Context.get(host.ctx, ContentStore).homes.pipe(Effect.orDie);
      const homeId = homes.find((home) => home.tier === "user")!.homeId;
      const changed = (relPath: string) =>
        host.controls.content.emitChange({ tier: "user", homeId, relPath });

      /** How many evaluations the read took when `change` landed mid-evaluation. */
      const crossed = (
        {
          probe,
        }: {
          readonly probe: {
            key: string;
            evaluations: number;
            started: Deferred.Deferred<void>;
            gate: Deferred.Deferred<void>;
          };
        },
        change: Effect.Effect<void>,
      ) =>
        Effect.gen(function* () {
          const reading = yield* Effect.forkChild(
            Context.get(host.ctx, ReadDoor)
              .value({ read: probe.key, args: { homeId } })
              .pipe(Effect.provideService(RequestIdentity, id)),
          );
          yield* Deferred.await(probe.started);
          yield* change;
          for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
          yield* Deferred.succeed(probe.gate, undefined);
          yield* Fiber.join(reading);
          return probe.evaluations;
        });

      // Content: the file itself, the directory listing it, and the home root all move.
      expect(yield* crossed(probes.file, changed("Settings/x.json"))).toBe(2);
      expect(yield* crossed(probes.directory, changed("Settings/y.json"))).toBe(2);
      expect(yield* crossed(probes.root, changed("Settings/deep/z.json"))).toBe(2);
      // A sibling file moves neither this file's dep nor anything it read.
      expect(yield* crossed(probes.unrelated, changed("Settings/other.json"))).toBe(1);

      // Revit: a session appearing moves the inventory; a document's new revision moves it.
      expect(
        yield* crossed(probes.inventory, host.controls.revit.addSession(revitSession(SESSION))),
      ).toBe(2);
      // A document opening moves it.
      expect(
        yield* crossed(
          probes.opened,
          settle(
            Effect.map(
              Context.get(host.ctx, RevitFleet).roster,
              (roster) => roster.documents.length === 1,
            ),
            host.controls.revit.pushEvent(SESSION, snapshot(0, 1)),
          ),
        ),
      ).toBe(2);
      expect(
        yield* crossed(
          probes.document,
          host.controls.revit.pushEvent(SESSION, snapshot(1, 2, "DocumentChanged")),
        ),
      ).toBe(2);
      // A `DocumentChanged` frame with no new revision still moves the document.
      expect(
        yield* crossed(
          probes.touched,
          host.controls.revit.pushEvent(SESSION, snapshot(2, 2, "DocumentChanged")),
        ),
      ).toBe(2);
      // The same document under a new opening fence (no change event) moves it.
      expect(
        yield* crossed(
          probes.reopened,
          host.controls.revit.pushEvent(SESSION, snapshot(3, 2, undefined, 2)),
        ),
      ).toBe(2);
      // The document closing moves it too (it left the roster).
      const closed = JSON.stringify({
        incarnationId: FENCE.incarnationId,
        seq: 4,
        documents: [],
        removedOpenIds: [FENCE.openId],
      });
      expect(yield* crossed(probes.closed, host.controls.revit.pushEvent(SESSION, closed))).toBe(2);
      expect((yield* Context.get(host.ctx, RevitFleet).roster).documents).toEqual([]);
    }),
  );
});
