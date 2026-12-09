import { and, eq } from "drizzle-orm";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { sha256WireBytes } from "@pe/host-internal/native-evidence";
import { peDbFixture, storedAction } from "./storage.ts";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { command, StepFailure } from "@pe/host-internal/command-executor";
import { commandRegistry } from "../src/command-registry.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { settle, testOffer } from "./effect-test.ts";
import { markDispatched } from "../src/action-dispatch.ts";
import { recordBridgeWireReply } from "./bridge-wire-fixture.ts";
import { runSdk, SDK_REQUEST_ID } from "../src/sdk-dispatch.ts";
import { replay } from "./sdk-replay.ts";

// K3: a Stop that lands after Revit has replied `wrote`, before the attempt settles its row.
// Only the bridge is mocked: it answers op.cancel as the SDK bridge does for a request no longer
// in flight. The registry's own default `cancel` maps that answer.
const human = { kind: "human", via: "local" } as const;
const wrote = {
  kind: "wrote" as const,
  transactions: ["k3 701"],
  added: 0,
  modified: 1,
  deleted: 0,
};
const notInFlight = (id: string) => `Request '${id}' is not in flight; nothing to cancel.`;
const bridge = {
  invoke: (_key: string, payload: { requestId: string }) =>
    Effect.succeed({
      value: {
        cancelled: false,
        requestId: payload.requestId,
        message: notInFlight(payload.requestId),
      },
      target: { session: "S", document: null },
    }),
};
const registryCancel = (nativeBridge = bridge) =>
  commandRegistry(nativeBridge as never, testOffer(), {} as never, () =>
    Effect.fail(Error("unused")),
  )("work.start").cancel!;

// sdk: runs through real runSdk/dispatchSdk with a recorded SDK envelope.
// unattested: a dispatched SDK step whose adapter recorded no SDK envelope.
type Shape = {
  retire?: "ok" | "throws";
  native?: "ok" | "cancelled";
  holdFirst?: boolean;
  sdk?: boolean;
  unattested?: boolean;
  sdkRequestId?: "match" | "mismatch";
  requestStop?: () => Promise<void>;
  /** Holds the attempt's settlement open: what is stored meanwhile is what a crash would leave. */
  holdSettle?: Promise<void>;
  nativeBridge?: typeof bridge;
};
async function fixture(shape: Shape) {
  const dir = await mkdtemp(join(tmpdir(), "pe-stop-after-write-"));
  const host = Scope.makeUnsafe();
  const journal = Context.get(
    await settle(Layer.buildWithScope(ActionJournalService.live(null, stateFixture(dir)), host)),
    ActionJournalService,
  );
  // Released by the test: Revit has replied, the attempt has not yet returned from the step.
  const release = Deferred.makeUnsafe<void>();
  const releaseSdk = Promise.withResolvers<void>();
  const before = Deferred.makeUnsafe<void>();
  const waiting: string[] = [];
  const replied: string[] = [];
  const rawWires = new Map<string, string>();
  const ran: string[] = [];
  journal.bindCommands({
    probe: async () => null,
    readOwnership:
      shape.requestStop || shape.holdSettle
        ? {
            open: ({ ownership }) => {
              const terminal = { kind: "settled", requiredDescendants: [], evidence: [] } as const;
              return {
                ownership,
                native: async () => {
                  throw Error("unused");
                },
                requestStop: shape.requestStop ?? (async () => {}),
                state: () => terminal,
                settle: async () => {
                  await shape.holdSettle;
                  return terminal;
                },
              };
            },
            flight: () => {
              throw Error("unused");
            },
          }
        : undefined,
    resolve: () =>
      command(
        {
          says: "Write, then retire Work",
          needs: "nothing",
          effect: "command",
          dirties: [],
          input: z.record(z.string(), z.unknown()),
        },
        z.null(),
        {
          bind: async () => ({ effects: [] }),
          run: (_ctx, execution) =>
            Effect.gen(function* () {
              // holdFirst: the Stop lands before any step exists, so nothing reached Revit.
              if (shape.holdFirst) {
                waiting.push("before");
                yield* Deferred.await(before);
              }
              if (shape.sdk && !shape.unattested) {
                yield* runSdk(
                  execution,
                  "test.write",
                  { argv: ["doc", "save", "--request-id", SDK_REQUEST_ID, "--json"] },
                  async (args) => {
                    const reqId = args[args.indexOf("--request-id") + 1]!;
                    replied.push(reqId);
                    await releaseSdk.promise;
                    const reportedId =
                      shape.sdkRequestId === "mismatch" ? "wrong-request-id" : reqId;
                    if (shape.native === "cancelled") {
                      const raw = replay("doc-save", {
                        result: { state: "cancelled", requestId: reportedId },
                        exitCode: 3,
                        diagnostics: [
                          {
                            code: "op.cancelled",
                            data: null,
                            detail: "Revit cancelled the request",
                            fix: null,
                          },
                        ],
                      });
                      rawWires.set(reqId, raw);
                      return raw;
                    }
                    const raw = replay("doc-save", {
                      result: { state: "ok", requestId: reportedId },
                    });
                    rawWires.set(reqId, raw);
                    return raw;
                  },
                );
                return null;
              }
              yield* execution.step("native", "test.write", {}, (id) =>
                Effect.gen(function* () {
                  yield* Effect.promise(() => markDispatched(id, shape.sdk ? "sdk" : "bridge"));
                  if (!shape.sdk) {
                    const raw = yield* Effect.promise(() =>
                      recordBridgeWireReply(id, "test.write", {
                        verdict: shape.native === "cancelled" ? "cancelled" : "ok",
                        result: shape.native === "cancelled" ? undefined : { ok: true },
                        touched: wrote,
                      }),
                    );
                    rawWires.set(id, raw);
                  }
                  replied.push(id);
                  yield* Deferred.await(release);
                  // Revit's own cancel after the script committed: 499 with `touched: wrote` already recorded.
                  if (shape.native === "cancelled")
                    return yield* Effect.fail(
                      new StepFailure("Revit cancelled the request", 499, "cancelled"),
                    );
                  return { ok: true };
                }),
              );
              return null;
            }),
          // The journal evaluates the declaration at the attempt's exit, a Stop included (K3).
          retire: shape.retire
            ? () => {
                ran.push("work.retire");
                if (shape.retire === "throws")
                  throw new StepFailure(
                    "Retirement requires a proven external outcome",
                    409,
                    "refused",
                  );
                return [];
              }
            : undefined,
          cancel: registryCancel(shape.nativeBridge),
        },
      ),
  });
  return {
    journal,
    /** The newest stored revision of one action, read from `pe.db`, not from memory. */
    stored: async (id: string) => storedAction(dir, id)?.body.value as Record<string, any>,
    replied,
    rawWire: (stepId: string) => rawWires.get(stepId),
    attempt: (commandId: string) => {
      const { opAttempt } = peDbSchema;
      return peDbFixture(dir)
        .db.select()
        .from(opAttempt)
        .where(and(eq(opAttempt.commandId, commandId), eq(opAttempt.kind, "native")))
        .limit(1)
        .get();
    },
    ran,
    waiting,
    release: () => {
      Deferred.doneUnsafe(release, Effect.void);
      releaseSdk.resolve();
    },
    start: () => Deferred.doneUnsafe(before, Effect.void),
    dispose: async () => {
      Deferred.doneUnsafe(release, Effect.void);
      releaseSdk.resolve();
      Deferred.doneUnsafe(before, Effect.void);
      await settle(Scope.close(host, Exit.void));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("D1: settlement during owned-read Stop leaves the terminal revision unchanged", async () => {
  const stopping = Promise.withResolvers<void>();
  const releaseStop = Promise.withResolvers<void>();
  const invoke = vi.fn(bridge.invoke);
  const f = await fixture({
    requestStop: () => {
      stopping.resolve();
      return releaseStop.promise;
    },
    nativeBridge: { invoke },
  });
  try {
    const id = "stop-during-settle";
    await f.journal.invoke(
      { id, key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(async () => {
      const [row] = await f.journal.list(undefined, id);
      expect(f.replied, JSON.stringify(row)).toHaveLength(1);
    });
    const stoppingAction = f.journal.cancel(id).catch((error: unknown) => String(error));
    await stopping.promise;
    f.release();
    const terminal = await f.journal.wait(id);
    expect(terminal.state).toBe("succeeded");
    releaseStop.resolve();
    const response = await stoppingAction;
    expect((await f.journal.list(undefined, id))[0]).toEqual(terminal);
    expect(invoke).not.toHaveBeenCalled();
    expect(response).toContain("only an active action can be cancelled");
  } finally {
    releaseStop.resolve();
    await f.dispose();
  }
});

test("a Stop saved after Revit replied answers with the row, not 'nothing to cancel'", async () => {
  const f = await fixture({});
  try {
    await f.journal.invoke(
      { id: "stop-after-reply", key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(() => expect(f.replied).toHaveLength(1));
    const stop = await f.journal
      .cancel("stop-after-reply")
      .catch((error: unknown) => ({ error: String(error) }));
    // The Stop is durable either way; the defect is that its caller is told it did nothing.
    expect((await f.journal.list(undefined, "stop-after-reply"))[0]).toMatchObject({
      cancellationRequested: true,
    });
    // Saved, and nothing was signalled: Revit held no request by that id (the door answers 200).
    expect(stop).toMatchObject({
      receipt: { id: "stop-after-reply", cancellationRequested: true },
      signalled: false,
    });
  } finally {
    await f.dispose();
  }
});

test("a Stop after the write never settles the action as 'cancelled before dispatch'", async () => {
  const f = await fixture({ retire: "ok" });
  try {
    await f.journal.invoke(
      { id: "stop-after-write", key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(() => expect(f.replied).toHaveLength(1));
    await f.journal.cancel("stop-after-write").catch(() => {});
    f.release();
    const settled = await f.journal.wait("stop-after-write");
    expect(settled.steps[0]).toMatchObject({
      key: "test.write",
      bridgeReply: "touched",
      touched: { kind: "wrote" },
    });
    // The model holds the write: the receipt must not say the action was cancelled before dispatch.
    expect(settled.state, JSON.stringify(settled)).not.toBe("cancelled");
    expect("error" in settled ? settled.error : "").not.toMatch(/before dispatch/);
    // A Stop does not undo a landed write: Work retires and the row succeeds, the Stop still recorded.
    expect(settled).toMatchObject({ state: "succeeded", cancellationRequested: true });
    const answer = settled.steps[0]!;
    const expectedSha = sha256WireBytes(f.rawWire(answer.id)!);
    expect(f.attempt("stop-after-write")).toMatchObject({
      state: "succeeded",
      evidenceSha: expectedSha,
    });
    expect(expectedSha).toMatch(/^[a-f0-9]{64}$/);
    expect(f.ran).toEqual(["work.retire"]);
  } finally {
    await f.dispose();
  }
});

test("Revit's own cancel after a committed write settles incomplete, never cancelled", async () => {
  const f = await fixture({ native: "cancelled" });
  try {
    await f.journal.invoke(
      { id: "cancel-after-commit", key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(() => expect(f.replied).toHaveLength(1));
    f.release();
    const settled = await f.journal.wait("cancel-after-commit");
    expect(settled.steps[0]).toMatchObject({ state: "cancelled", touched: { kind: "wrote" } });
    expect(settled, JSON.stringify(settled)).toMatchObject({ state: "incomplete" });
  } finally {
    await f.dispose();
  }
});

test("guard: a Stop before any dispatch still settles cancelled with notDispatched", async () => {
  const f = await fixture({ holdFirst: true });
  try {
    await f.journal.invoke(
      { id: "stop-before", key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(() => expect(f.waiting).toHaveLength(1));
    await f.journal.cancel("stop-before");
    f.start();
    const settled = await f.journal.wait("stop-before");
    expect(f.replied).toHaveLength(0);
    expect(settled, JSON.stringify(settled)).toMatchObject({
      state: "cancelled",
      notDispatched: true,
    });
  } finally {
    await f.dispose();
  }
});

test("a Stop after the write, then a retirement that fails on its own, settles incomplete", async () => {
  const f = await fixture({ retire: "throws" });
  try {
    await f.journal.invoke(
      { id: "stop-retire-fails", key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(() => expect(f.replied).toHaveLength(1));
    await f.journal.cancel("stop-retire-fails");
    f.release();
    const settled = await f.journal.wait("stop-retire-fails");
    expect(settled, JSON.stringify(settled)).toMatchObject({
      state: "incomplete",
      cancellationRequested: true,
      error: "Retirement requires a proven external outcome",
    });
    // A declaration that throws records its failure, never a retirement; the row stays incomplete.
    expect(f.ran).toEqual(["work.retire"]);
    expect(settled.steps.map((each) => `${each.key}:${each.state}`)).toEqual([
      "test.write:succeeded",
      "work.retirement-declaration:failed",
    ]);
    expect(settled.retirements).toBe("unrecorded");
  } finally {
    await f.dispose();
  }
});

test("PU-51a: a first declaration failure is stored with its step and 'unrecorded' before settle", async () => {
  const settling = Promise.withResolvers<void>();
  const f = await fixture({ retire: "throws", holdSettle: settling.promise });
  const id = "declaration-fails-before-settle";
  try {
    await f.journal.invoke(
      { id, key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(() => expect(f.replied).toHaveLength(1));
    f.release();
    // Settlement is held: a crash here leaves exactly these bytes for the next boot.
    await vi.waitFor(async () => {
      const stored = await f.stored(id);
      expect(
        stored.steps.map((each: { key: string; state: string }) => `${each.key}:${each.state}`),
      ).toEqual(["test.write:succeeded", "work.retirement-declaration:failed"]);
      expect(stored.retirements).toBe("unrecorded");
      expect(stored.state).toBe("running");
    });
  } finally {
    settling.resolve();
    await f.journal.wait(id);
    await f.dispose();
  }
});

test("an SDK-lane cancel with no touched report keeps its answer: cancelled, not incomplete", async () => {
  const f = await fixture({ native: "cancelled", sdk: true });
  try {
    await f.journal.invoke(
      { id: "sdk-cancel", key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(() => expect(f.replied).toHaveLength(1));
    f.release();
    const settled = await f.journal.wait("sdk-cancel");
    expect(settled.steps[0]).not.toHaveProperty("touched");
    expect(settled, JSON.stringify(settled)).toMatchObject({ state: "cancelled" });
    const answer = settled.steps[0]!;
    const expectedSha = sha256WireBytes(f.rawWire(answer.id)!);
    expect(f.attempt("sdk-cancel")).toMatchObject({
      state: "cancelled",
      evidenceSha: expectedSha,
    });
    expect(expectedSha).toMatch(/^[a-f0-9]{64}$/);
  } finally {
    await f.dispose();
  }
});

test("P29(a): an SDK success with a verified envelope commits succeeded with a 64-hex evidenceSha", async () => {
  const f = await fixture({ sdk: true, retire: "ok" });
  const id = "sdk-verified-success";
  try {
    await f.journal.invoke(
      { id, key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(() => expect(f.replied).toHaveLength(1));
    f.release();
    const settled = await f.journal.wait(id);
    expect(settled, JSON.stringify(settled)).toMatchObject({ state: "succeeded" });
    const answer = settled.steps[0]!;
    expect(answer).toMatchObject({
      key: "test.write",
      transport: "sdk",
      state: "succeeded",
    });
    expect(answer).not.toHaveProperty("sdkEnvelope");
    const sha = sha256WireBytes(f.rawWire(answer.id)!);
    expect(sha).toMatch(/^[a-f0-9]{64}$/);
    expect(f.attempt(id)).toMatchObject({ state: "succeeded", evidenceSha: sha });
    expect(f.ran).toEqual(["work.retire"]);
  } finally {
    await f.dispose();
  }
});

test("P29(b): an SDK native step without a verified envelope stays unknown in the journal and open in SQLite", async () => {
  const f = await fixture({ sdk: true, unattested: true, retire: "ok" });
  const id = "unattested-answer";
  try {
    await f.journal.invoke(
      { id, key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(() => expect(f.replied).toHaveLength(1));
    f.release();
    const settled = await f.journal.wait(id);
    expect(settled).toMatchObject({
      state: "unknown",
      steps: [{ state: "unknown", dispatchedAt: expect.any(String) }],
    });
    expect(f.attempt(id)).toMatchObject({ state: "open", evidenceSha: null });
    expect(f.ran).toEqual([]);
  } finally {
    await f.dispose();
  }

  const mismatched = await fixture({ sdk: true, sdkRequestId: "mismatch", retire: "ok" });
  const badId = "mismatched-sdk-envelope";
  try {
    await mismatched.journal.invoke(
      { id: badId, key: "w", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await vi.waitFor(() => expect(mismatched.replied).toHaveLength(1));
    mismatched.release();
    const settled = await mismatched.journal.wait(badId);
    expect(settled).toMatchObject({
      state: "unknown",
      steps: [{ state: "unknown", dispatchedAt: expect.any(String) }],
    });
    expect(mismatched.attempt(badId)).toMatchObject({ state: "open", evidenceSha: null });
    expect(mismatched.ran).toEqual([]);
  } finally {
    await mismatched.dispose();
  }
});
