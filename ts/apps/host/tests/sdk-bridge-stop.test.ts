import type { Caller } from "@pe/host-contracts/agent";
import {
  ERROR_CODES,
  type OpEnvelope,
  type OpRequestEnvelope,
  type OpsCancelResult,
} from "@pe/host-contracts/pe-revit-contract";
import {
  ActionJournal,
  HomeRead,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RunRegistry,
  WorkRead,
  writer,
  type Command,
  type RequestIdentityValue,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { makeOpEnvelope } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { openRevit } from "../../../tests/isolated-home/fake-sdk.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { RevitOperatorClient, type RevitOperatorService } from "../src/local/revit-transport.ts";
import { settle, settleSync } from "./effect-test.ts";

const OP_KEY = "revit.context.summary";
const HUMAN_ID: RequestIdentityValue = {
  requestId: "req-stop-human",
  caller: { kind: "human", via: "cli" },
  readOnly: false,
};

const turnOf = (thread: string, turn: string): Caller => {
  const run = { thread, turn };
  return { kind: "pea", context: `ctx-${thread}`, thread, run, root: run };
};

interface MockBridge {
  readonly sessionId: string;
  readonly operator: RevitOperatorService;
}

function makeOperatorBridge(handlers: {
  readonly invokeOp: (req: OpRequestEnvelope) => Promise<OpEnvelope>;
  readonly cancelOp?: (requestId: string) => Promise<OpsCancelResult>;
}): MockBridge {
  const config = resolveDesktopHostConfig();
  const sessionId = `bridge-${randomUUID()}`;
  const obs = openRevit(
    { id: sessionId, pid: process.pid, processStartUtc: new Date().toISOString() },
    [],
    { pipeName: `pipe-${sessionId}`, lane: config.lane, sourceRoot: config.sourceRoot },
  );
  const pipeClient = {
    listDocs: async () => ({ documents: [] }),
    ping: async () => ({
      ok: true,
      agentId: "agent-1",
      productId: "Pe.Tools",
      apiThreadLatencyMs: 1,
      timestampUtc: new Date().toISOString(),
    }),
    watchEvents: async function* (opts?: { signal?: AbortSignal }) {
      await new Promise<void>((resolve) => {
        opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    invokeOp: (req: OpRequestEnvelope) => handlers.invokeOp(req),
    getOp: async (requestId: string) =>
      makeOpEnvelope({
        requestId,
        opName: "op.unknown",
        verdict: "rejected",
        error: { code: ERROR_CODES.OP_NOT_FOUND, message: "Unknown", retryable: false },
      }),
    cancelOp: (requestId: string) =>
      handlers.cancelOp
        ? handlers.cancelOp(requestId)
        : Promise.resolve({
            requestId,
            productId: "Pe.Tools",
            cancelRequested: false,
            alreadySettled: false,
          }),
  };
  const operator = {
    listSessions: async () => [obs],
    forPipe: () => pipeClient,
  } as unknown as RevitOperatorService;
  return { sessionId, operator };
}

async function bootCoreWithBridge(root: string, bridge: MockBridge, scope: Scope.Closeable) {
  const config = resolveDesktopHostConfig();
  const layer = desktopHostLayer(config, {
    ports: {
      authorityDb: { path: join(root, "pe.db"), walCheckpointInterval: null },
      cacheDb: { path: join(root, "cache.db") },
      blobs: { rootDir: join(root, "blobs") },
      revitOperatorLayer: Layer.succeed(RevitOperatorClient, bridge.operator),
      revitTransport: { pollInterval: "50 millis" },
    },
  });
  const ctx = await settle(Layer.buildWithScope(layer, scope));
  const fleet = Context.get(ctx, RevitFleet);
  const journal = Context.get(ctx, ActionJournal);
  const runs = Context.get(ctx, RunRegistry);
  const revitRead = Context.get(ctx, RevitRead);
  const workRead = Context.get(ctx, WorkRead);
  const homeRead = Context.get(ctx, HomeRead);
  for (let i = 0; i < 100; i++) {
    const roster = await settle(fleet.roster);
    if (roster.sessions.some((s) => s.sessionId === bridge.sessionId)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  return { fleet, journal, runs, revitRead, workRead, homeRead };
}

describe("P-024 / P-029 desktop Stop integrity witnesses on @pe/host-core (zero-mock)", () => {
  test("Witness 1 (J-M1): Stop winning before dispatch refuses 499 (notDispatched) and never sends ops.invoke", async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-p029-w1-"));
    const scope = Scope.makeUnsafe();
    let opRunCount = 0;
    const firstEntered = Deferred.makeUnsafe<void>();
    const releaseFirst = Deferred.makeUnsafe<void>();

    const bridge = makeOperatorBridge({
      invokeOp: async (req) => {
        opRunCount++;
        if (opRunCount === 1) {
          settleSync(Deferred.succeed(firstEntered, undefined));
          await settle(Deferred.await(releaseFirst));
        }
        return makeOpEnvelope({
          requestId: req.requestId,
          opName: req.opName,
          verdict: "committed",
          effectKnowledge: "confirmed",
          result: { runId: req.requestId, verdict: "ok", result: { count: opRunCount } },
        });
      },
    });

    try {
      const { journal, runs, revitRead, workRead, homeRead } = await bootCoreWithBridge(
        root,
        bridge,
        scope,
      );
      const by = await settle(writer(HUMAN_ID).pipe(Effect.provideService(RunRegistry, runs)));
      const runSessionCmd = (id: string, input: Record<string, unknown>) =>
        journal
          .execute(
            {
              key: OP_KEY,
              bind: () =>
                Effect.succeed({
                  prepared: null,
                  claims: [],
                  consumes: [],
                  footprint: [],
                  target: { kind: "session", session: bridge.sessionId },
                }),
              run: (_p, step) =>
                step
                  .native({
                    key: OP_KEY,
                    sessionId: bridge.sessionId,
                    body: input,
                    target: null,
                  })
                  .pipe(Effect.as({})),
            },
            input,
            by,
            { id, target: { kind: "session", session: bridge.sessionId }, wait: false },
          )
          .pipe(
            Effect.provideService(RevitRead, revitRead),
            Effect.provideService(WorkRead, workRead),
            Effect.provideService(HomeRead, homeRead),
            Effect.provide(FeedDepsNoopLayer),
          );

      const act1 = `act-hold-${randomUUID()}`;
      await settle(runSessionCmd(act1, { first: true }));
      await settle(Deferred.await(firstEntered));

      const act2 = `act-stop-${randomUUID()}`;
      await settle(runSessionCmd(act2, { second: true }));
      await settle(journal.cancel(act2, by));

      settleSync(Deferred.succeed(releaseFirst, undefined));
      const [r1, r2] = await Promise.all([settle(journal.wait(act1)), settle(journal.wait(act2))]);
      expect(r1.state).toBe("succeeded");
      expect(r2.state).toBe("cancelled");
      if (r2.state === "cancelled") {
        expect(r2.notDispatched).toBe(true);
      }
      const r2Step = r2.steps[0];
      expect(r2Step?.state).toBe("cancelled");
      if (r2Step?.state === "cancelled") {
        expect(r2Step.status).toBe(499);
      }
      expect(opRunCount).toBe(1);
    } finally {
      settleSync(Deferred.succeed(releaseFirst, undefined));
      await settle(Scope.close(scope, Exit.void));
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  test("Witness 1b (J-M2 / L-M2): run-level Stop blocks an uncommitted step with 499 (notDispatched) and never sends ops.invoke", async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-p029-w1b-"));
    const scope = Scope.makeUnsafe();
    let opRunCount = 0;

    const bridge = makeOperatorBridge({
      invokeOp: async (req) => {
        opRunCount++;
        return makeOpEnvelope({
          requestId: req.requestId,
          opName: req.opName,
          verdict: "committed",
          effectKnowledge: "confirmed",
          result: { runId: req.requestId, verdict: "ok", result: {} },
        });
      },
    });

    try {
      const { journal, runs, revitRead, workRead, homeRead } = await bootCoreWithBridge(
        root,
        bridge,
        scope,
      );
      const pea = turnOf("thread-lm2", "turn-lm2");
      await settle(runs.open({ thread: "thread-lm2", turn: "turn-lm2" }, [], false));
      const peaId: RequestIdentityValue = {
        requestId: "req-pea-lm2",
        caller: pea,
        readOnly: false,
      };
      const by = await settle(writer(peaId).pipe(Effect.provideService(RunRegistry, runs)));

      const stopBeforeStepCommand: Command<Record<string, never>, Record<string, never>> = {
        key: OP_KEY,
        bind: () =>
          Effect.succeed({
            target: { kind: "session", session: bridge.sessionId },
            claims: [],
            consumes: [],
            footprint: [],
            prepared: {},
          }),
        run: (_prepared, step) =>
          Effect.gen(function* () {
            yield* runs.apply({
              type: "stop-requested",
              thread: "thread-lm2",
              turn: "turn-lm2",
            });
            const dispatched = yield* step.native({
              key: OP_KEY,
              sessionId: bridge.sessionId,
              body: {},
              target: null,
            });
            expect(dispatched.outcome).toMatchObject({ kind: "cancelled", notDispatched: true });
            return { result: null };
          }),
      };

      const actId = `act-lm2-${randomUUID()}`;
      const receipt = await settle(
        journal
          .execute(stopBeforeStepCommand, {}, by, { id: actId, wait: true })
          .pipe(
            Effect.provide(FeedDepsNoopLayer),
            Effect.provideService(RevitRead, revitRead),
            Effect.provideService(WorkRead, workRead),
            Effect.provideService(HomeRead, homeRead),
            Effect.provideService(RequestIdentity, peaId),
          ),
      );
      expect(receipt.state).toBe("cancelled");
      const step0 = receipt.steps[0];
      expect(step0?.state).toBe("cancelled");
      if (step0?.state === "cancelled") {
        expect(step0.status).toBe(499);
        expect(step0.notDispatched).toBe(true);
      }
      expect(opRunCount).toBe(0);
    } finally {
      await settle(Scope.close(scope, Exit.void));
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  test("Witness 2 (J-M3): cancel sends ops.cancel concurrently with held ops.invoke and settles cancelled", async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-p029-w2-"));
    const scope = Scope.makeUnsafe();
    const runStarted = Deferred.makeUnsafe<string>();
    const releaseRun = Deferred.makeUnsafe<void>();
    const cancelHits: string[] = [];

    const bridge = makeOperatorBridge({
      invokeOp: async (req) => {
        settleSync(Deferred.succeed(runStarted, req.requestId));
        await settle(Deferred.await(releaseRun));
        return makeOpEnvelope({
          requestId: req.requestId,
          opName: req.opName,
          verdict: "cancelled",
          effectKnowledge: "unchanged",
        });
      },
      cancelOp: async (requestId) => {
        cancelHits.push(requestId);
        settleSync(Deferred.succeed(releaseRun, undefined));
        return {
          requestId,
          productId: "Pe.Tools",
          cancelRequested: true,
          alreadySettled: false,
        };
      },
    });

    try {
      const { journal, runs, revitRead, workRead, homeRead } = await bootCoreWithBridge(
        root,
        bridge,
        scope,
      );
      const by = await settle(writer(HUMAN_ID).pipe(Effect.provideService(RunRegistry, runs)));

      const actId = `act-w2-${randomUUID()}`;
      await settle(
        journal
          .execute(
            {
              key: OP_KEY,
              bind: () =>
                Effect.succeed({
                  prepared: null,
                  claims: [],
                  consumes: [],
                  footprint: [],
                  target: { kind: "session", session: bridge.sessionId },
                }),
              run: (_p, step) =>
                step
                  .native({
                    key: OP_KEY,
                    sessionId: bridge.sessionId,
                    body: {},
                    target: null,
                  })
                  .pipe(Effect.as({})),
            },
            {},
            by,
            {
              id: actId,
              target: { kind: "session", session: bridge.sessionId },
              wait: false,
            },
          )
          .pipe(
            Effect.provideService(RevitRead, revitRead),
            Effect.provideService(WorkRead, workRead),
            Effect.provideService(HomeRead, homeRead),
            Effect.provide(FeedDepsNoopLayer),
          ),
      );
      const stepId = await settle(Deferred.await(runStarted));

      const cancelResult = await settle(journal.cancel(actId, by));
      expect(cancelResult.signalled).toBe(true);

      const final = await settle(journal.wait(actId));
      expect(cancelHits).toEqual([stepId]);
      expect(final.state).toBe("cancelled");
      expect(final.cancellationRequested).toBe(true);
    } finally {
      settleSync(Deferred.succeed(releaseRun, undefined));
      await settle(Scope.close(scope, Exit.void));
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  test("Witness 2b (L-M4): cancel racing before ops.invoke finishes reaches Revit and cancels the live attempt", async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-p029-w2b-"));
    const scope = Scope.makeUnsafe();
    const runStarted = Deferred.makeUnsafe<string>();
    const releaseRun = Deferred.makeUnsafe<void>();
    let cancelCount = 0;

    const bridge = makeOperatorBridge({
      invokeOp: async (req) => {
        settleSync(Deferred.succeed(runStarted, req.requestId));
        await settle(Deferred.await(releaseRun));
        return makeOpEnvelope({
          requestId: req.requestId,
          opName: req.opName,
          verdict: "cancelled",
          effectKnowledge: "unchanged",
        });
      },
      cancelOp: async (requestId) => {
        cancelCount++;
        settleSync(Deferred.succeed(releaseRun, undefined));
        return {
          requestId,
          productId: "Pe.Tools",
          cancelRequested: true,
          alreadySettled: false,
        };
      },
    });

    try {
      const { fleet } = await bootCoreWithBridge(root, bridge, scope);
      const reqId = `req-lm4-${randomUUID()}`;
      const dispatchPromise = settle(
        fleet.dispatch({
          requestId: reqId,
          intentSha: "a".repeat(64) as never,
          sessionId: bridge.sessionId,
          key: OP_KEY,
          body: {},
          target: null,
          via: null,
        }),
      );
      await settle(Deferred.await(runStarted));
      await settle(fleet.cancel(reqId));
      const dispatched = await dispatchPromise;
      expect(cancelCount).toBe(1);
      expect(dispatched.outcome.kind).toBe("cancelled");
    } finally {
      settleSync(Deferred.succeed(releaseRun, undefined));
      await settle(Scope.close(scope, Exit.void));
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
