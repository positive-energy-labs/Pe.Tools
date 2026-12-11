import { createServer, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import { and, eq } from "drizzle-orm";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import { NodeServices } from "@effect/platform-node";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import type { ActionStep } from "@pe/host-contracts/agent";
import { RevitBridge } from "@pe/host-internal/bridge";
import { command, StepFailure } from "@pe/host-internal/command-executor";
import { computeBridgeSessionId } from "@pe/host-contracts/contracts";
import { sha256WireBytes } from "@pe/host-internal/native-evidence";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { recordDecodedTerminal } from "../src/action-dispatch.ts";
import { readBridge, RevitBridgeLive } from "../src/bridge.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { SdkBridgeDiscovery } from "../src/sdk-bridge-discovery.ts";
import { followSdkOp, type SdkOpAvailability } from "../src/sdk-bridge-transport.ts";
import { readNativeReceipt } from "../src/native-receipts.ts";
import { recoverSdkStep } from "../src/sdk-dispatch.ts";
import { writeJournal } from "../src/journal-rows.ts";
import { settle } from "./effect-test.ts";
import { peDbFixture } from "./storage.ts";
import { replay } from "./sdk-replay.ts";
import { sdkEnvelope } from "./native-receipt-fixture.ts";
import { withFakeSdkCli } from "./sdk-cli-fixture.ts";

const { opAttempt } = peDbSchema;
const caller = { kind: "human", via: "local" } as const;
const token = "v3-settlement-token";
const nativeProcess = {
  pid: process.pid,
  processStartUtc: "1970-01-01T00:00:01.0000000Z",
  executable: "Revit.exe",
};
const touchedNone = { kind: "none" as const };
const observation = { documentKey: "project:old", revision: 2 };
const wrote = {
  kind: "wrote" as const,
  transactions: ["Apply"],
  added: 0,
  modified: 1,
  deleted: 0,
};

function snapshot(incarnationId: string, seq: number) {
  const openId = `${incarnationId}-open`;
  const key = "project:old";
  const fence = { incarnationId, openId, keyEpoch: 0 };
  return {
    incarnationId,
    seq,
    documents: [
      {
        openId,
        key,
        fence,
        title: "old",
        path: null,
        window: "windowed",
        isActive: true,
        isFamily: false,
        persistence: "unsaved",
        changeRevision: 7,
        stamp: { saves: 0, isModified: true },
      },
    ],
    lineage: [],
    modal: null,
  };
}

function sendSnapshot(response: ServerResponse, frame: ReturnType<typeof snapshot>) {
  response.write(
    `: keepalive\n\nid: ${frame.incarnationId}:${frame.seq}\nevent: snapshot\ndata: ${JSON.stringify(frame)}\n\n`,
  );
}

interface LateBridgeHarness {
  readonly dir: string;
  readonly port: number;
  readonly journal: ActionJournalService["Service"];
  readonly invoke: (id: string, mode: string) => Promise<void>;
  readonly abandonedPost: PromiseWithResolvers<string>;
  readonly allowLate: PromiseWithResolvers<void>;
  readonly lastLateWire: () => string | undefined;
  readonly lastOkWire: () => string | undefined;
  readonly dispose: () => Promise<void>;
}

async function createLateBridgeHarness(
  options: {
    readonly check?: (mode: string, result: unknown) => void;
    readonly afterStep1?: (step1Id: string) => Effect.Effect<void>;
    readonly recover?: (step: ActionStep) => Promise<{
      step: ActionStep;
      evidence: unknown;
      wireEvidence?: import("@pe/host-internal/native-evidence").VerifiedNativeEvidence;
    }>;
  } = {},
): Promise<LateBridgeHarness> {
  const dir = await mkdtemp(join(tmpdir(), "p29-v3-late-"));
  const scope = Scope.makeUnsafe();
  const abandonedPost = Promise.withResolvers<string>();
  const allowLate = Promise.withResolvers<void>();
  let lateWire: string | undefined;
  let okWire: string | undefined;
  let stream: ServerResponse | undefined;
  const server = createServer((request, response) => {
    const handle = async () => {
      const path = request.url!;
      if (path.startsWith("/events")) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        stream = response;
        sendSnapshot(response, snapshot("first", 1));
        return;
      }
      const send = (frame: unknown) => {
        const raw = JSON.stringify(frame);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(raw);
        return raw;
      };
      if (path === "/op/run") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const { requestId, key, body } = z
          .object({
            requestId: z.uuid(),
            key: z.string(),
            body: z.object({ mode: z.string().optional() }),
          })
          .parse(JSON.parse(Buffer.concat(chunks).toString()));
        if (key === "project.home.get") {
          send({ requestId, key, verdict: "ok", result: { path: null }, touched: touchedNone });
          return;
        }
        if (body.mode === "bad") {
          send({
            requestId,
            key,
            verdict: "ok",
            result: { value: 42 },
            touched: { kind: "wrote", untrusted: true },
            evidence: observation,
          });
          return;
        }
        if (body.mode === "abandoned") {
          send({
            requestId,
            key,
            verdict: "abandoned",
            code: "AbandonedStillRunning",
            detail: "Still running on Revit main thread",
            touched: { kind: "unknown", reason: "cancelled-mid-effect" },
            evidence: observation,
          });
          abandonedPost.resolve(requestId);
          return;
        }
        if (body.mode === "alt-ok") {
          send({
            requestId,
            key,
            verdict: "ok",
            result: { value: 999 },
            touched: wrote,
            evidence: observation,
          });
          return;
        }
        if (body.mode === "alt-fail") {
          send({
            requestId,
            key,
            verdict: "failed",
            detail: "conflicting late failure",
            statusCode: 500,
            touched: wrote,
            evidence: observation,
          });
          return;
        }
        okWire = send({
          requestId,
          key,
          verdict: "ok",
          result: { value: 1 },
          touched: wrote,
          evidence: observation,
        });
        return;
      }
      if (path.startsWith("/op/")) {
        const requestId = decodeURIComponent(path.slice("/op/".length));
        await allowLate.promise;
        lateWire = send({
          requestId,
          key: "test.sdk.http",
          verdict: "abandoned",
          code: "AbandonedStillRunning",
          late: {
            requestId,
            key: "test.sdk.http",
            verdict: "ok",
            result: { value: 42 },
            touched: wrote,
            evidence: observation,
            settledUtc: "2026-12-09T01:23:45.0000000Z",
          },
        });
        return;
      }
      response.writeHead(404).end();
    };
    void handle();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Expected loopback port");
  const sessionId = (await computeBridgeSessionId({
    processId: nativeProcess.pid,
    processStartUtcUnixMs: Date.parse(nativeProcess.processStartUtc),
  }))!;
  const discovery = Layer.succeed(
    SdkBridgeDiscovery,
    Effect.succeed({
      sessions: [
        {
          sessionId,
          sdkSessionId: "sdk-v3-late",
          instanceId: "first",
          port: address.port,
          token,
          processId: nativeProcess.pid,
          processStartUtc: nativeProcess.processStartUtc,
          processStartUtcUnixMs: Date.parse(nativeProcess.processStartUtc),
          year: 2026,
          buildStamp: null,
        },
      ],
      unreadable: new Set<string>(),
      complete: true,
    }),
  );
  const journalContext = await settle(
    Layer.buildWithScope(
      ActionJournalService.live(null, stateFixture(dir), FetchHttpClient.layer),
      scope,
    ),
  );
  const journal = Context.get(journalContext, ActionJournalService);
  const bridgeScope = await settle(Scope.fork(scope));
  const bridge = Context.get(
    await settle(
      Layer.buildWithScope(RevitBridgeLive, bridgeScope).pipe(
        Effect.provide(journalContext),
        Effect.provide(discovery),
        Effect.provide(FetchHttpClient.layer),
        Effect.provide(NodeServices.layer),
      ),
    ),
    RevitBridge,
  );
  await expect.poll(async () => (await settle(bridge.list)).length).toBe(1);
  journal.bindCommands({
    probe: async () => null,
    resolve: () =>
      command(
        {
          says: "Wire",
          needs: "nothing",
          effect: "command",
          dirties: [],
          input: z.object({ mode: z.string() }),
        },
        z.null(),
        {
          bind: async () => ({ effects: [] }),
          ...(options.recover ? { recover: options.recover } : {}),
          run: ({ admission }, execution) =>
            Effect.gen(function* () {
              let step1Id = "";
              const out = yield* execution.step(
                "native",
                "test.sdk.http",
                { mode: admission.input.mode },
                (requestId) => {
                  step1Id = requestId;
                  return readBridge(
                    bridge,
                    { session: sessionId, key: null },
                    "test.sdk.http",
                    { mode: admission.input.mode },
                    requestId,
                  );
                },
                options.check
                  ? {
                      check: (result) => options.check!(admission.input.mode, result),
                    }
                  : undefined,
              );
              if (options.afterStep1) yield* options.afterStep1(step1Id);
              return out;
            }),
        },
      ),
  });
  return {
    dir,
    port: address.port,
    journal,
    abandonedPost,
    allowLate,
    lastLateWire: () => lateWire,
    lastOkWire: () => okWire,
    invoke: async (id, mode) => {
      await journal.invoke(
        { id, key: "wire", target: { kind: "host" }, input: { mode } },
        { caller, basis: null },
      );
    },
    dispose: async () => {
      stream?.end();
      await settle(Scope.close(scope, Exit.void));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("V3-A: recoverSdkStep and readNativeReceipt accept no caller-supplied byte reader", async () => {
  // Production functions must not accept a caller-supplied reader or stdout returning arbitrary bytes:
  // recoverSdkStep(step) has arity 1 (was 2 with read); readNativeReceipt(step, original, successor?) has arity 3 (was 4 with read);
  // spawnPeRevit(args, limit) must have strictly 2 parameters (note `.length` alone stops at `limit = "15 minutes"`, so check AST too).
  expect(recoverSdkStep.length).toBe(1);
  expect(readNativeReceipt.length).toBe(3);

  const wirePath = resolve(import.meta.dirname, "../src/native-wire.ts");
  const wireSource = ts.createSourceFile(
    wirePath,
    readFileSync(wirePath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const spawnDecl = wireSource.statements.find(
    (stmt): stmt is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(stmt) && stmt.name?.text === "spawnPeRevit",
  );
  expect(spawnDecl).toBeDefined();
  expect(
    spawnDecl!.parameters.map((param) =>
      ts.isIdentifier(param.name) ? param.name.text : param.name.getText(wireSource),
    ),
  ).toEqual(["args", "limit"]);

  // Even calling reflectively with a fabricated reader callback must NEVER invoke it to mint
  // a VerifiedNativeEvidence token or commit a fabricated terminal to pe.db.
  let fabricatedReaderCalled = false;
  const fakeStep: ActionStep = {
    id: "s-forged",
    key: "doc.save",
    kind: "native",
    transport: "sdk",
    input: { argv: ["doc", "save", "--request-id", "s-forged", "--json"] },
    dispatchedAt: "2026-12-09T00:00:00Z",
    state: "unknown",
    status: 503,
    error: "lost",
  };
  const fabricatedReader = async () => {
    fabricatedReaderCalled = true;
    return replay("op-result", {
      result: {
        requestId: "s-forged",
        state: "ok",
        receipt: {
          requestId: "s-forged",
          key: "doc.save",
          pid: 42,
          processStartUtc: "2026-12-09T00:00:00Z",
          verdict: "ok",
        },
        response: { payload: { ok: true }, touched: { kind: "none" } },
      },
    });
  };
  const dir = await mkdtemp(join(tmpdir(), "p29-v3-forged-reader-"));
  try {
    const recovered = await withFakeSdkCli(
      () => ({ exitCode: 1, stdout: "", stderr: "unavailable" }),
      async () =>
        await (
          recoverSdkStep as unknown as (
            step: ActionStep,
            read?: () => Promise<string>,
          ) => Promise<{
            wireEvidence?: import("@pe/host-internal/native-evidence").VerifiedNativeEvidence;
          }>
        )(fakeStep, fabricatedReader).catch(() => ({ wireEvidence: undefined })),
    );
    expect(fabricatedReaderCalled).toBe(false);
    expect(recovered.wireEvidence).toBeUndefined();

    const recoveredBridge = await withFakeSdkCli(
      () => ({ exitCode: 1, stdout: "", stderr: "unavailable" }),
      async () =>
        await (
          readNativeReceipt as unknown as (
            step: ActionStep,
            original: { pid: number; processStartUtc: string },
            read?: () => Promise<string>,
          ) => Promise<{
            wireEvidence?: import("@pe/host-internal/native-evidence").VerifiedNativeEvidence;
          }>
        )(fakeStep, { pid: 42, processStartUtc: "2026-12-09T00:00:00Z" }, fabricatedReader).catch(
          () => ({ wireEvidence: undefined }),
        ),
    );
    expect(fabricatedReaderCalled).toBe(false);
    expect(recoveredBridge.wireEvidence).toBeUndefined();

    // Verify no fabricated token can slip into writeJournal.
    const db = peDbFixture(dir);
    const receipt = {
      schema: 1 as const,
      id: "10000000-0000-4000-8000-000000000901",
      revision: 1,
      at: "2026-12-09T00:00:00Z",
      stamp: null,
      join: {
        actionId: "10000000-0000-4000-8000-000000000901",
        requestId: "10000000-0000-4000-8000-000000000901",
      },
      body: {
        kind: "action" as const,
        value: {
          id: "c-forged-reader",
          key: "doc.save",
          state: "succeeded" as const,
          result: { ok: true },
          caller,
          basis: null,
          effects: [],
          consumes: [],
          claims: [],
          target: { kind: "host" as const },
          input: {},
          steps: [
            {
              id: fakeStep.id,
              key: fakeStep.key,
              kind: "native" as const,
              transport: "sdk" as const,
              input: fakeStep.input,
              dispatchedAt: fakeStep.dispatchedAt,
              state: "succeeded" as const,
              result: { ok: true },
            },
          ],
          prepared: { state: "ready" as const, value: null },
          recovery: [],
          retirements: "none" as const,
          startedAt: "2026-12-09T00:00:00Z",
        },
      },
    };
    await expect(
      writeJournal(db, {
        mappings: [],
        receipts: [{ receipt, stored: receipt }],
        stepEvidence: recovered.wireEvidence
          ? new Map([["s-forged", recovered.wireEvidence]])
          : undefined,
        incarnation: db.incarnation,
        now: Date.now(),
      }),
    ).rejects.toThrow(/op_attempt_native_evidence|CHECK constraint failed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("V3-B: late bridge terminal runs the step's post-reply check and settles failed with valid wire evidence", async () => {
  const h = await createLateBridgeHarness({
    check: (mode) => {
      if (mode === "abandoned") throw Error("post-reply check rejected the result");
    },
  });
  try {
    await h.invoke("abandoned", "abandoned");
    const abandonedId = await h.abandonedPost.promise;
    expect((await h.journal.wait("abandoned")).steps[0]?.state).toBe("unknown");

    h.allowLate.resolve();
    await expect
      .poll(async () => (await h.journal.list(undefined, "abandoned"))[0]?.steps[0]?.state)
      .not.toBe("unknown");

    const settled = (await h.journal.list(undefined, "abandoned"))[0]!;
    expect(settled.steps[0]).toMatchObject({
      id: abandonedId,
      state: "failed",
      error: "post-reply check rejected the result",
      touched: wrote,
      nativeEvidence: observation,
    });
    const attempt = peDbFixture(h.dir)
      .db.select({ state: opAttempt.state, evidenceSha: opAttempt.evidenceSha })
      .from(opAttempt)
      .where(and(eq(opAttempt.commandId, "abandoned"), eq(opAttempt.id, abandonedId)))
      .get();
    expect(attempt).toEqual({
      state: "failed",
      evidenceSha: sha256WireBytes(h.lastLateWire()!),
    });
  } finally {
    await h.dispose();
  }
});

test("V3-B: late bridge terminal arriving after close() begins is refused and writes nothing", async () => {
  const h = await createLateBridgeHarness();
  try {
    await h.invoke("abandoned", "abandoned");
    const abandonedId = await h.abandonedPost.promise;
    expect((await h.journal.wait("abandoned")).steps[0]?.state).toBe("unknown");

    const internal = h.journal as unknown as {
      lateDispatches: Map<string, () => void>;
      rows: Map<string, { steps: ActionStep[] }>;
      settleLateBridgeTerminal?: (...args: unknown[]) => Promise<void>;
      settleStep?: (...args: unknown[]) => Promise<unknown>;
    };
    await expect.poll(() => internal.lateDispatches.has(abandonedId)).toBe(true);

    // Deterministically race close() against the late settlement entering the journal.
    const raced = Promise.withResolvers<void>();
    if (typeof internal.settleStep === "function") {
      const orig = internal.settleStep.bind(h.journal);
      internal.settleStep = async (...args: unknown[]) => {
        const closing = h.journal.close();
        const late = orig(...args);
        await closing;
        const out = await late;
        raced.resolve();
        return out;
      };
      h.allowLate.resolve();
      await raced.promise;
    } else {
      const closing = h.journal.close();
      h.allowLate.resolve();
      await closing;
      await new Promise((r) => setTimeout(r, 150));
    }

    expect(internal.rows.get("abandoned")?.steps[0]?.state).toBe("unknown");
    expect(internal.lateDispatches.has(abandonedId)).toBe(false);
    const attempt = peDbFixture(h.dir)
      .db.select({ state: opAttempt.state, evidenceSha: opAttempt.evidenceSha })
      .from(opAttempt)
      .where(and(eq(opAttempt.commandId, "abandoned"), eq(opAttempt.id, abandonedId)))
      .get();
    expect(attempt).toEqual({ state: "open", evidenceSha: null });
  } finally {
    await h.dispose();
  }
});

test("V3-B: malformed bridge terminal (invalid-touched) leaks no lateDispatches handler", async () => {
  const h = await createLateBridgeHarness();
  try {
    await h.invoke("bad", "bad");
    const bad = (await h.journal.wait("bad")).steps[0]!;
    expect(bad).toMatchObject({
      state: "unknown",
      bridgeReply: "invalid-touched",
    });
    const internal = h.journal as unknown as {
      lateDispatches: Map<string, () => void>;
    };
    expect(internal.lateDispatches.has(bad.id)).toBe(false);
    expect(internal.lateDispatches.size).toBe(0);
  } finally {
    await h.dispose();
  }
});

test("V3-B: recovery settling an abandoned step before the late bridge reply unregisters lateDispatches immediately", async () => {
  const h = await createLateBridgeHarness({
    recover: (step) =>
      withFakeSdkCli(
        () =>
          sdkEnvelope({
            requestId: step.id,
            state: "ok",
            receipt: {
              requestId: step.id,
              key: step.key,
              pid: nativeProcess.pid,
              processStartUtc: nativeProcess.processStartUtc,
              verdict: "ok",
            },
            response: { payload: { value: 42 }, touched: wrote, evidence: observation },
          }),
        () => readNativeReceipt(step, nativeProcess),
      ),
  });
  try {
    await h.invoke("abandoned", "abandoned");
    const abandonedId = await h.abandonedPost.promise;
    expect((await h.journal.wait("abandoned")).steps[0]?.state).toBe("unknown");

    const internal = h.journal as unknown as {
      lateDispatches: Map<string, () => void>;
    };
    await expect.poll(() => internal.lateDispatches.has(abandonedId)).toBe(true);

    // Recovery settles the step first.
    const recovered = await h.journal.recover("abandoned");
    expect(recovered.steps[0]?.state).toBe("succeeded");
    expect(internal.lateDispatches.has(abandonedId)).toBe(false);

    // Late reply arrives afterwards: must remain a no-op with zero leaked handlers.
    h.allowLate.resolve();
    await new Promise((r) => setTimeout(r, 150));
    expect(internal.lateDispatches.has(abandonedId)).toBe(false);
  } finally {
    await h.dispose();
  }
});

test("V3-B (R5a): once a late-bridge step settles succeeded, a second late-bridge reply never changes state, result, evidence_sha, or re-runs check", async () => {
  let checkCalls = 0;
  const h = await createLateBridgeHarness({
    check: () => {
      checkCalls++;
    },
  });
  try {
    await h.invoke("abandoned", "abandoned");
    const abandonedId = await h.abandonedPost.promise;
    expect((await h.journal.wait("abandoned")).steps[0]?.state).toBe("unknown");

    const internal = h.journal as unknown as {
      lateDispatches: Map<string, () => void>;
    };
    await expect.poll(() => internal.lateDispatches.has(abandonedId)).toBe(true);

    // Mint two real wire-backed bridge terminals for the same stepId from the loopback HTTP server:
    // reply 1 is ok ({ value: 1 }), reply 2 is a conflicting ok ({ value: 999 }) and a conflicting failure.
    const mintBridgeTerminal = async (mode: "ok" | "alt-ok" | "alt-fail") => {
      const available = Deferred.makeUnsafe<SdkOpAvailability>();
      const followed = await settle(
        followSdkOp(
          { port: h.port, token },
          abandonedId,
          "test.sdk.http",
          JSON.stringify({ requestId: abandonedId, key: "test.sdk.http", body: { mode } }),
          available,
          () => Effect.void,
        ),
      );
      expect(followed.terminal).toBeDefined();
      expect(followed.wireEvidence).toBeDefined();
      const outcome =
        followed.frame.verdict === "ok"
          ? { state: "succeeded" as const, result: followed.frame.result }
          : {
              state: "failed" as const,
              error: followed.frame.detail ?? "conflicting late failure",
              status: 502,
            };
      return {
        transport: "bridge" as const,
        ...followed.terminal!,
        outcome,
        wireEvidence: followed.wireEvidence!,
      };
    };

    const firstReply = await mintBridgeTerminal("ok");
    const expectedSha = sha256WireBytes(h.lastOkWire()!);
    const conflictingOk = await mintBridgeTerminal("alt-ok");
    const conflictingFail = await mintBridgeTerminal("alt-fail");

    // Fire reply 1 and both conflicting replies concurrently while the late handler is registered
    // so reply 2 & 3 queue behind reply 1 inside settleStep({ source: "late-bridge" }).
    await Promise.all([
      recordDecodedTerminal(abandonedId, firstReply),
      recordDecodedTerminal(abandonedId, conflictingOk),
      recordDecodedTerminal(abandonedId, conflictingFail),
    ]);

    expect(checkCalls).toBe(1);
    const row = (await h.journal.list(undefined, "abandoned"))[0]!;
    expect(row.steps[0]).toMatchObject({
      id: abandonedId,
      state: "succeeded",
      result: { value: 1 },
    });
    const attempt = peDbFixture(h.dir)
      .db.select({ state: opAttempt.state, evidenceSha: opAttempt.evidenceSha })
      .from(opAttempt)
      .where(and(eq(opAttempt.commandId, "abandoned"), eq(opAttempt.id, abandonedId)))
      .get();
    expect(attempt).toEqual({ state: "succeeded", evidenceSha: expectedSha });
  } finally {
    h.allowLate.resolve();
    await h.dispose();
  }
});

test("V3-B (R5b): once a live step settles succeeded, a second live settlement never changes state, result, evidence_sha, or re-runs check", async () => {
  let checkCalls = 0;
  const step1Settled = Promise.withResolvers<string>();
  const releaseCommand = Promise.withResolvers<void>();
  const h = await createLateBridgeHarness({
    check: () => {
      checkCalls++;
    },
    afterStep1: (step1Id) =>
      Effect.promise(async () => {
        step1Settled.resolve(step1Id);
        await releaseCommand.promise;
      }),
  });
  try {
    const invoked = h.invoke("live-twice", "ok");
    const step1Id = await step1Settled.promise;
    const expectedSha = sha256WireBytes(h.lastOkWire()!);
    expect(checkCalls).toBe(1);

    const internal = h.journal as unknown as {
      stepChecks: Map<string, (result: unknown) => void>;
      settleStep: (received: {
        readonly source: "live";
        readonly actionId: string;
        readonly stepId: string;
        readonly stepKey: string;
        readonly entered: boolean;
        readonly outcome:
          | { readonly kind: "returned"; readonly result: unknown }
          | { readonly kind: "threw"; readonly error: unknown };
        readonly executor: Record<string, unknown>;
        readonly onRow: (row: unknown) => void;
        readonly onDeclarationFailure: (error: unknown) => void;
      }) => Promise<{ readonly evidenceFailure?: unknown; readonly checkError?: unknown }>;
    };
    // Re-attach the check spy to prove settleStep({ source: "live" }) never re-runs it for a settled step.
    internal.stepChecks.set(step1Id, () => {
      checkCalls++;
    });

    // Deliver a conflicting second live return AND a conflicting live throw while the action row
    // is still running (step 2 paused) and step 1 is already succeeded.
    await internal.settleStep({
      source: "live",
      actionId: "live-twice",
      stepId: step1Id,
      stepKey: "test.sdk.http",
      entered: true,
      outcome: { kind: "returned", result: { value: 999 } },
      executor: {},
      onRow: () => {},
      onDeclarationFailure: () => {},
    });
    await internal.settleStep({
      source: "live",
      actionId: "live-twice",
      stepId: step1Id,
      stepKey: "test.sdk.http",
      entered: true,
      outcome: { kind: "threw", error: new StepFailure("duplicate live failure", 500, "failed") },
      executor: {},
      onRow: () => {},
      onDeclarationFailure: () => {},
    });

    releaseCommand.resolve();
    await invoked;
    const finished = await h.journal.wait("live-twice");
    expect(checkCalls).toBe(1);
    expect(finished.steps[0]).toMatchObject({
      id: step1Id,
      state: "succeeded",
      result: { value: 1 },
    });
    const attempt = peDbFixture(h.dir)
      .db.select({ state: opAttempt.state, evidenceSha: opAttempt.evidenceSha })
      .from(opAttempt)
      .where(and(eq(opAttempt.commandId, "live-twice"), eq(opAttempt.id, step1Id)))
      .get();
    expect(attempt).toEqual({ state: "succeeded", evidenceSha: expectedSha });
  } finally {
    releaseCommand.resolve();
    await h.dispose();
  }
});
