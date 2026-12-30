import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { HttpRouter } from "effect/http";
import { expect, test } from "vite-plus/test";
import type { Caller } from "@pe/host-contracts/agent";
import {
  ERROR_CODES,
  type OpEnvelope,
  type OpRequestEnvelope,
} from "@pe/host-contracts/pe-revit-contract";
import {
  ActionJournal,
  AuthorityDb,
  hostCoreLayer,
  RequestIdentity,
  RevitFleet,
  RunRegistry,
  WorkWrite,
  writer,
  type RequestIdentityValue,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { desktopHostLayer, localPortsLayer } from "../src/compose.ts";
import { blobUploadRoute } from "../src/call-route.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import { RevitOperatorClient, type RevitOperatorService } from "../src/local/revit-transport.ts";
import { openRevit } from "../../../tests/isolated-home/fake-sdk.ts";
import { makeOpEnvelope } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { effectTest, settle, settleSync } from "./effect-test.ts";

const human: Caller = { kind: "human", via: "local" };
const turnOf = (thread: string, turn: string): Caller => {
  const run = { thread, turn };
  return { kind: "pea", context: `ctx-${thread}`, thread, run, root: run };
};
const idOf = (caller: Caller): RequestIdentityValue => ({
  requestId: `req-${caller.kind}-${randomUUID()}`,
  caller,
  readOnly: false,
});
const settleTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

effectTest(
  "P-024: a stopped or ended Pea turn is refused at the core Work door and the live /actions/blobs HTTP door",
  () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "pe-stop-admission-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(root, { recursive: true, force: true })),
      );
      const config = resolveDesktopHostConfig();
      const coreLayer = desktopHostLayer(config, {
        ports: {
          authorityDb: { path: join(root, "pe.db"), walCheckpointInterval: null },
          cacheDb: { path: join(root, "cache.db") },
          blobs: { rootDir: join(root, "blobs") },
        },
      });
      const ctx = yield* Layer.build(coreLayer);
      const runs = Context.get(ctx, RunRegistry);
      const workWrite = Context.get(ctx, WorkWrite);

      let activeCaller: Caller = human;
      const identity = HttpRouter.middleware<{ provides: RequestIdentity }>()(
        (handler) =>
          Effect.suspend(() => Effect.provideService(handler, RequestIdentity, idOf(activeCaller))),
        { global: true },
      );
      const { handler, dispose } = HttpRouter.toWebHandler(
        blobUploadRoute.pipe(Layer.provide(identity), Layer.provide(Layer.succeedContext(ctx))),
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));

      const upload = (as: Caller) => {
        activeCaller = as;
        return Effect.promise(() =>
          handler(
            new Request("http://pe.test/actions/blobs", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ fileName: "note.txt", base64: btoa("hello") }),
            }),
            ctx as never,
          ),
        );
      };
      const workRefusal = (as: Caller) =>
        Effect.gen(function* () {
          const by = yield* writer(idOf(as));
          yield* workWrite.put(
            {
              binding: "file",
              route: "settings",
              file: { home: "user", path: "probe.json" },
            },
            { doc: { value: 1 }, expectedRevision: 0 } as never,
            by,
          );
          return undefined;
        }).pipe(
          Effect.provideService(RunRegistry, runs),
          Effect.catch((error) => Effect.succeed(error)),
        );

      const stopped = turnOf("t-stop", "turn-1");
      const ended = turnOf("t-end", "turn-1");
      const open = turnOf("t-open", "turn-1");
      for (const pea of [stopped, ended, open])
        if (pea.kind === "pea" && pea.run) yield* runs.open(pea.run, [], false);

      expect(
        yield* Effect.exit(writer(idOf(stopped)).pipe(Effect.provideService(RunRegistry, runs))),
      ).toSatisfy(Exit.isSuccess);
      expect((yield* upload(stopped)).status).toBe(200);

      yield* runs.apply({ type: "stop-requested", thread: "t-stop", turn: "turn-1" });
      yield* runs.apply({
        type: "ended",
        thread: "t-end",
        turn: "turn-1",
        reason: "completed",
      });

      const expectedRefusals = [
        [stopped, "run.stopped", 409] as const,
        [ended, "run.closed", 409] as const,
      ];
      for (const [pea, problem, status] of expectedRefusals) {
        const workErr = yield* workRefusal(pea);
        expect(workErr).toMatchObject({ status, problem });
        const blobs = yield* upload(pea);
        expect(blobs.status).toBe(status);
        expect(blobs.headers.get("x-pe-refusal")).toBe(problem);
      }

      const loose: Caller = { kind: "pea", context: "ctx-loose", thread: "t-loose" };
      expect(yield* workRefusal(loose)).toMatchObject({ status: 403, problem: "run.none" });
      const looseBlobs = yield* upload(loose);
      expect(looseBlobs.status).toBe(403);
      expect(looseBlobs.headers.get("x-pe-refusal")).toBe("run.none");

      expect((yield* upload(human)).status).toBe(200);
      expect((yield* upload(open)).status).toBe(200);
    }),
);

test("P-024: Stop sends POST /op/:id/cancel over the wire while AuthorityDb's write gate is held", async () => {
  await settle(
    Effect.scoped(
      Effect.gen(function* () {
        const root = mkdtempSync(join(tmpdir(), "pe-stop-lock-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(root, { recursive: true, force: true })),
        );
        const config = resolveDesktopHostConfig();
        const dbFile = join(root, "pe.db");

        let gate: Promise<void> | null = null;
        let openGate = () => {};
        const parked = new Set<string>();

        const entered = yield* Deferred.make<string>();
        const released = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => openGate()).pipe(Effect.andThen(Deferred.succeed(released, undefined))),
        );

        const cancels: string[] = [];
        const sessionId = `bridge-stop-lock-${randomUUID()}`;
        const nowIso = new Date().toISOString();
        const obs = openRevit({ id: sessionId, pid: process.pid, processStartUtc: nowIso }, [], {
          pipeName: `pipe-${sessionId}`,
          sourceRoot: config.sourceRoot,
          lane: config.lane,
        });
        const pipeClient = {
          listDocs: async () => ({ documents: [] }),
          ping: async () => ({
            ok: true,
            agentId: "agent-1",
            productId: "Pe.Tools",
            apiThreadLatencyMs: 1,
            timestampUtc: nowIso,
          }),
          watchEvents: async function* (opts?: { signal?: AbortSignal }) {
            await new Promise<void>((resolve) => {
              opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          },
          invokeOp: async (req: OpRequestEnvelope): Promise<OpEnvelope> => {
            settleSync(Deferred.succeed(entered, req.requestId));
            await settle(Deferred.await(released));
            return makeOpEnvelope({
              requestId: req.requestId,
              opName: req.opName,
              verdict: "cancelled",
              effectKnowledge: "unchanged",
            });
          },
          getOp: async (requestId: string): Promise<OpEnvelope> =>
            makeOpEnvelope({
              requestId,
              opName: "op.unknown",
              verdict: "rejected",
              error: { code: ERROR_CODES.OP_NOT_FOUND, message: "Unknown", retryable: false },
            }),
          cancelOp: async (requestId: string) => {
            cancels.push(requestId);
            settleSync(Deferred.succeed(released, undefined));
            return {
              requestId,
              productId: "Pe.Tools",
              cancelRequested: true,
              alreadySettled: false,
            };
          },
        };
        const operator = {
          listSessions: async () => [obs],
          forPipe: () => pipeClient,
        } as unknown as RevitOperatorService;
        const endpoint = { sessionId };

        const gatedAuthorityLayer = Layer.effect(
          AuthorityDb,
          Effect.gen(function* () {
            const inner = yield* AuthorityDb;
            const wrapped: AuthorityDb["Service"] = {
              ...inner,
              tx: (label, fn) =>
                Effect.gen(function* () {
                  if (gate) {
                    parked.add(label);
                    yield* Effect.promise(() => gate!);
                  }
                  return yield* inner.tx(label, fn);
                }),
            };
            return wrapped;
          }),
        ).pipe(Layer.provide(desktopAuthorityDbLayer(dbFile, { walCheckpointInterval: null })));

        const basePorts = localPortsLayer(config, {
          authorityDb: { path: dbFile, walCheckpointInterval: null },
          cacheDb: { path: join(root, "cache.db") },
          blobs: { rootDir: join(root, "blobs") },
          revitOperatorLayer: Layer.succeed(RevitOperatorClient, operator),
          revitTransport: { pollInterval: "50 millis" },
        });
        const ports = Layer.merge(basePorts, gatedAuthorityLayer);
        const coreLayer = hostCoreLayer().pipe(Layer.provideMerge(ports));
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const ctx = yield* Layer.buildWithScope(coreLayer, scope);
        const runs = Context.get(ctx, RunRegistry);
        const journal = Context.get(ctx, ActionJournal);
        const fleet = Context.get(ctx, RevitFleet);

        for (let i = 0; i < 100; i++) {
          const roster = yield* fleet.roster;
          if (roster.sessions.some((s) => s.sessionId === endpoint.sessionId)) break;
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
        }

        const pea = turnOf("t-stop", "turn-1");
        if (pea.kind === "pea" && pea.run) yield* runs.open(pea.run, [], false);
        const peaWriter = yield* writer(idOf(pea)).pipe(Effect.provideService(RunRegistry, runs));
        const humanWriter = yield* writer(idOf(human)).pipe(
          Effect.provideService(RunRegistry, runs),
        );

        const sessionCmd = (key: string) => ({
          key,
          bind: () =>
            Effect.succeed({
              prepared: null,
              claims: [],
              consumes: [],
              footprint: [],
              target: { kind: "session" as const, session: endpoint.sessionId },
            }),
          run: (_p: null, step: import("@pe/host-core").StepRunner) =>
            step
              .native({
                key: "revit.context.summary",
                sessionId: endpoint.sessionId,
                body: {},
                target: null,
              })
              .pipe(Effect.as({})),
        });

        yield* journal
          .execute(sessionCmd("test.stop.write"), {}, peaWriter, {
            id: "stop-1",
            target: { kind: "session", session: endpoint.sessionId },
            wait: false,
          })
          .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(ctx));
        const stepId = yield* Deferred.await(entered);

        gate = new Promise<void>((resolve) => {
          openGate = resolve;
        });
        const queuedFiber = yield* Effect.forkChild(
          journal
            .execute(sessionCmd("test.quick"), {}, humanWriter, {
              id: "queued-1",
              target: { kind: "session", session: endpoint.sessionId },
              wait: false,
            })
            .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(ctx)),
        );
        for (let i = 0; i < 50 && !parked.has("journal.execute"); i++) yield* settleTurn;
        const admissionWaiting = parked.has("journal.execute");

        const stopFiber = yield* Effect.forkChild(
          runs.apply({ type: "stop-requested", thread: "t-stop", turn: "turn-1" }),
        );
        for (let i = 0; i < 100; i++) {
          if (cancels.length && parked.has("journal.cancel-run")) break;
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 15)));
        }
        const sent = [...cancels];
        openGate();
        gate = null;
        expect(admissionWaiting).toBe(true);
        expect(parked.has("journal.cancel-run")).toBe(true);
        expect(sent).toEqual([stepId]);
        yield* Fiber.await(stopFiber);
        yield* Fiber.await(queuedFiber);
        const settled = yield* journal.wait("stop-1");
        expect(cancels).toEqual([stepId]);
        expect(settled.state).not.toBe("running");
        expect(settled.cancellationRequested).toBe(true);
      }),
    ),
  );
}, 15_000);
