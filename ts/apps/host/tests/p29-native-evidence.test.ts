import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { and, eq } from "drizzle-orm";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import {
  canonicalRouteInput,
  persistedReceiptSchema,
  type ActionStep,
  type Receipt,
} from "@pe/host-contracts/agent";
import {
  bootstrapInstallArgv,
  bootstrapVerifyArgv,
  sessionListArgv,
} from "@pe/host-contracts/pe-revit-contract";
import { command, StepFailure } from "@pe/host-internal/command-executor";
import { sha256WireBytes, sha256WirePair } from "@pe/host-internal/native-evidence";
import { openPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { markDispatched, recordDecodedTerminal } from "../src/action-dispatch.ts";
import { ActionJournal } from "../src/action-journal.ts";
import { journalRows, writeJournal } from "../src/journal-rows.ts";
import { verifiedEvidenceSha } from "../src/native-wire.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import {
  followSdkOp,
  isUnresolvedSdkFrame,
  type SdkOpAvailability,
} from "../src/sdk-bridge-transport.ts";
import * as nativeEvidencePublic from "@pe/host-internal/native-evidence";
import * as bridgeTransportModule from "../src/sdk-bridge-transport.ts";
import { recoverSdkStep, runSdk, SDK_REQUEST_ID } from "../src/sdk-dispatch.ts";
import { settle } from "./effect-test.ts";
import { replay } from "./sdk-replay.ts";
import { withFakeSdkCli } from "./sdk-cli-fixture.ts";
import { peDbFixture } from "./storage.ts";

vi.mock("../src/host-ownership.ts", async (original) => ({
  ...(await original<typeof import("../src/host-ownership.ts")>()),
  hostRevitState: { kind: "machine" as const },
}));

const human = { kind: "human", via: "local" } as const;
const { command: commandTable, opAttempt } = peDbSchema;

const preSliceDdl = readFileSync(
  new URL(
    "../../../packages/host-internal/src/sqlite/fixtures/pre-slice-0001.sql",
    import.meta.url,
  ),
  "utf8",
);

const uuid = (n: number) => `20000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

async function withJournal(
  prefix: string,
  resolve: Parameters<ActionJournal["bindCommands"]>[0]["resolve"],
  extra: Partial<Parameters<ActionJournal["bindCommands"]>[0]> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const scope = Scope.makeUnsafe();
  const journal = Context.get(
    await settle(Layer.buildWithScope(ActionJournalService.live(null, stateFixture(dir)), scope)),
    ActionJournalService,
  );
  journal.bindCommands({
    probe: async () => null,
    resolve,
    ...extra,
  });
  return {
    dir,
    journal,
    commandRow: (id: string) =>
      peDbFixture(dir).db.select().from(commandTable).where(eq(commandTable.id, id)).limit(1).get(),
    attemptRow: (commandId: string, stepId?: string) =>
      peDbFixture(dir)
        .db.select()
        .from(opAttempt)
        .where(
          stepId
            ? and(eq(opAttempt.commandId, commandId), eq(opAttempt.id, stepId))
            : and(eq(opAttempt.commandId, commandId), eq(opAttempt.kind, "native")),
        )
        .limit(1)
        .get(),
    dispose: async () => {
      await settle(Scope.close(scope, Exit.void));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const simpleDef = {
  says: "P29 contract test",
  needs: "nothing",
  effect: "command",
  dirties: [],
  input: z.record(z.string(), z.unknown()),
} as const;

test("C1: live SDK success (session start / doc save / bootstrap) commits evidence_sha=sha(rawStdout)", async () => {
  const rawByKey = new Map<string, string>();
  let currentKey = "";
  const f = await withJournal("p29-c1-", (key) =>
    command(simpleDef, z.null(), {
      bind: async () => ({ effects: [] }),
      run: (_ctx, execution) => {
        currentKey = key;
        if (key === "c1.session-start") {
          return runSdk(execution, "instances.start", {
            argv: ["session", "start", "--id", "acc-r1", "--request-id", SDK_REQUEST_ID, "--json"],
          });
        }
        if (key === "c1.doc-save") {
          return runSdk(execution, "doc.save", {
            argv: ["doc", "save", "--request-id", SDK_REQUEST_ID, "--json"],
          });
        }
        return runSdk(execution, "machine.bootstrap.install", {
          argv: bootstrapInstallArgv({ year: "2025" }),
        });
      },
    }),
  );
  try {
    await withFakeSdkCli(
      (args) => {
        if (args[0] === "session" && args[1] === "start") {
          const reqId = args[args.indexOf("--request-id") + 1]!;
          const raw = replay("session-start", { result: { state: "ok", requestId: reqId } });
          rawByKey.set(currentKey, raw);
          return raw;
        }
        if (args[0] === "doc" && args[1] === "save") {
          const reqId = args[args.indexOf("--request-id") + 1]!;
          const raw = replay("doc-save", { result: { state: "ok", requestId: reqId } });
          rawByKey.set(currentKey, raw);
          return raw;
        }
        const raw = replay(
          "bootstrap-verify",
          {
            result: {
              verb: "install",
              years: [2025],
              ok: true,
              actions: [{ year: 2025, op: "install", status: "ok", dest: "C:/addins/2025/b" }],
            },
            exitCode: 0,
          },
          "missing",
        );
        rawByKey.set(currentKey, raw);
        return raw;
      },
      async () => {
        for (const key of ["c1.session-start", "c1.doc-save", "c1.bootstrap"] as const) {
          await f.journal.invoke(
            { id: key, key, target: { kind: "host" }, input: {} },
            { caller: human, basis: null },
          );
          const settled = await f.journal.wait(key);
          expect(settled.state, key).toBe("succeeded");
          expect(settled.steps[0]).not.toHaveProperty("sdkEnvelope");
          const raw = rawByKey.get(key)!;
          expect(f.commandRow(key)?.state, key).toBe("succeeded");
          expect(f.attemptRow(key), key).toMatchObject({
            state: "succeeded",
            dispatchedMs: expect.any(Number),
            evidenceSha: sha256WireBytes(raw),
          });
        }
      },
    );
  } finally {
    await f.dispose();
  }
});

test("C2: live SDK terminals (session failed, session refused with legs, doc failed/cancelled, bootstrap ok:false, options.check throw) commit failed|cancelled with sha(rawStdout)", async () => {
  const rawById = new Map<string, string>();
  let currentCase = "";
  const f = await withJournal("p29-c2-", (key) =>
    command(simpleDef, z.null(), {
      bind: async () => ({ effects: [] }),
      run: (_ctx, execution) => {
        currentCase = key;
        switch (key) {
          case "c2a.session-failed":
          case "c2b.session-refused-legs":
            return runSdk(execution, "instances.stop", {
              argv: ["session", "stop", "--request-id", SDK_REQUEST_ID, "--json"],
            });
          case "c2c.doc-failed":
          case "c2c.doc-cancelled":
            return runSdk(execution, "doc.save", {
              argv: ["doc", "save", "--request-id", SDK_REQUEST_ID, "--json"],
            });
          case "c2d.bootstrap-fail":
            return runSdk(execution, "machine.bootstrap.verify", {
              argv: bootstrapVerifyArgv({ year: "2025" }),
            });
          case "c2e.check-throws-unknown":
            return runSdk(
              execution,
              "doc.save",
              { argv: ["doc", "save", "--request-id", SDK_REQUEST_ID, "--json"] },
              {
                check: () => {
                  throw new StepFailure("post-reply check rejected the SDK result", 503, "unknown");
                },
              },
            );
          default:
            return runSdk(
              execution,
              "doc.save",
              { argv: ["doc", "save", "--request-id", SDK_REQUEST_ID, "--json"] },
              {
                check: () => {
                  throw Error("post-reply check rejected the SDK result");
                },
              },
            );
        }
      },
    }),
  );
  try {
    await withFakeSdkCli(
      (args) => {
        const reqId = args.includes("--request-id")
          ? args[args.indexOf("--request-id") + 1]!
          : null;
        let raw: string;
        switch (currentCase) {
          case "c2a.session-failed":
            raw = replay("session-stop", {
              result: { state: "failed", requestId: reqId, legs: [] },
              diagnostics: [{ code: "op.failed", data: null, detail: "stop failed", fix: null }],
              exitCode: 3,
            });
            break;
          case "c2b.session-refused-legs":
            raw = replay("session-stop", {
              result: {
                state: "refused",
                requestId: reqId,
                legs: [
                  {
                    name: "stop",
                    status: "ok",
                    detail: null,
                    observedAtUtc: "2026-12-09T00:00:00Z",
                  },
                ],
              },
              diagnostics: [
                {
                  code: "op.stale-expectation",
                  data: null,
                  detail: "refused after leg",
                  fix: null,
                },
              ],
              exitCode: 3,
            });
            break;
          case "c2c.doc-failed":
            raw = replay("doc-save", {
              result: { state: "failed", requestId: reqId },
              diagnostics: [{ code: "op.failed", data: null, detail: "doc failed", fix: null }],
              exitCode: 3,
            });
            break;
          case "c2c.doc-cancelled":
            raw = replay("doc-save", {
              result: { state: "cancelled", requestId: reqId },
              diagnostics: [
                { code: "op.cancelled", data: null, detail: "doc cancelled", fix: null },
              ],
              exitCode: 3,
            });
            break;
          case "c2d.bootstrap-fail":
            raw = replay("bootstrap-verify", { result: { ok: false }, exitCode: 3 }, "missing");
            break;
          default:
            raw = replay("doc-save", { result: { state: "ok", requestId: reqId } });
            break;
        }
        rawById.set(currentCase, raw);
        return raw;
      },
      async () => {
        const cases = [
          ["c2a.session-failed", "failed"],
          ["c2b.session-refused-legs", "failed"],
          ["c2c.doc-failed", "failed"],
          ["c2c.doc-cancelled", "cancelled"],
          ["c2d.bootstrap-fail", "failed"],
          ["c2e.check-throws", "failed"],
          ["c2e.check-throws-unknown", "failed"],
        ] as const;
        for (const [id, expectedAttemptState] of cases) {
          await f.journal.invoke(
            { id, key: id, target: { kind: "host" }, input: {} },
            { caller: human, basis: null },
          );
          const settled = await f.journal.wait(id);
          expect(settled.state, id).not.toBe("unknown");
          expect(settled.steps[0]?.state, id).toBe(expectedAttemptState);
          const raw = rawById.get(id)!;
          expect(f.attemptRow(id), id).toMatchObject({
            state: expectedAttemptState,
            dispatchedMs: expect.any(Number),
            evidenceSha: sha256WireBytes(raw),
          });
        }
      },
    );
  } finally {
    await f.dispose();
  }
});

test("C3: wrong or null requestId settles unknown/open with NULL evidence; pre-dispatch refusal with legs:[] settles refused with NULL dispatched_ms & NULL evidence", async () => {
  let currentCase = "";
  const f = await withJournal("p29-c3-", (key) =>
    command(simpleDef, z.null(), {
      bind: async () => ({ effects: [] }),
      run: (_ctx, execution) => {
        currentCase = key;
        if (key === "c3a.wrong-id" || key === "c3a.null-id") {
          return runSdk(execution, "doc.save", {
            argv: ["doc", "save", "--request-id", SDK_REQUEST_ID, "--json"],
          });
        }
        return runSdk(execution, "instances.start", {
          expectSession: "absent",
          argv: ["session", "start", "--year", "2025", "--request-id", SDK_REQUEST_ID, "--json"],
        });
      },
    }),
  );
  try {
    await withFakeSdkCli(
      (args) => {
        if (currentCase === "c3a.wrong-id")
          return replay("doc-save", { result: { state: "ok", requestId: "wrong-id" } });
        if (currentCase === "c3a.null-id")
          return replay("doc-save", { result: { state: "ok", requestId: null } });
        const reqId = args[args.indexOf("--request-id") + 1]!;
        return replay("session-start", {
          result: { state: "refused", requestId: reqId, legs: [] },
          diagnostics: [
            { code: "op.stale-expectation", data: null, detail: "session exists", fix: null },
          ],
          exitCode: 3,
        });
      },
      async () => {
        for (const id of ["c3a.wrong-id", "c3a.null-id"] as const) {
          await f.journal.invoke(
            { id, key: id, target: { kind: "host" }, input: {} },
            { caller: human, basis: null },
          );
          const settled = await f.journal.wait(id);
          expect(settled.state, id).toBe("unknown");
          expect(f.commandRow(id)?.state, id).toBe("unknown");
          const attempt = f.attemptRow(id);
          expect(["open", "unknown"]).toContain(attempt?.state);
          expect(attempt?.evidenceSha, id).toBeNull();
        }

        await f.journal.invoke(
          { id: "c3b.refused", key: "c3b.refused", target: { kind: "host" }, input: {} },
          { caller: human, basis: null },
        );
        const refused = await f.journal.wait("c3b.refused");
        expect(refused).toMatchObject({ state: "failed", notDispatched: true });
        expect(f.commandRow("c3b.refused")?.state).toBe("refused");
        expect(f.attemptRow("c3b.refused")).toMatchObject({
          state: "refused",
          dispatchedMs: null,
          evidenceSha: null,
        });
      },
    );
  } finally {
    await f.dispose();
  }
});

test("C4: bridge live HTTP SdkOpFrame (ok/failed/cancelled) commits sha(rawBody); invalid-touched settles unknown/open with NULL evidence", async () => {
  const rawBodies = new Map<string, string>();
  let mode: "ok" | "ok-bom" | "failed" | "cancelled" | "invalid-touched" = "ok";

  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        requestId: string;
        key: string;
      };
      const payload =
        mode === "ok" || mode === "ok-bom"
          ? {
              verdict: "ok",
              requestId: body.requestId,
              key: body.key,
              result: { applied: true },
              touched: { kind: "wrote", transactions: ["t1"], added: 1, modified: 0, deleted: 0 },
            }
          : mode === "failed"
            ? {
                verdict: "failed",
                requestId: body.requestId,
                key: body.key,
                detail: "revit failed",
                touched: { kind: "rolledBack" },
              }
            : mode === "cancelled"
              ? {
                  verdict: "cancelled",
                  requestId: body.requestId,
                  key: body.key,
                  detail: "revit cancelled",
                  touched: { kind: "none" },
                }
              : {
                  verdict: "ok",
                  requestId: body.requestId,
                  key: body.key,
                  result: { applied: true },
                  touched: { kind: "not-a-valid-touched-kind" },
                };
      const raw = (mode === "ok-bom" ? "\uFEFF" : "") + JSON.stringify(payload);
      rawBodies.set(body.requestId, raw);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(raw);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Expected loopback port");
  const endpoint = { port: address.port, token: "test-token" };

  const f = await withJournal("p29-c4-", () =>
    command(simpleDef, z.null(), {
      bind: async () => ({ effects: [] }),
      run: (_ctx, execution) =>
        execution.step("native", "fans.apply", {}, (requestId) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => markDispatched(requestId, "bridge"));
            const available = yield* Deferred.make<SdkOpAvailability>();
            const { frame, terminal, wireEvidence } = yield* followSdkOp(
              endpoint,
              requestId,
              "fans.apply",
              JSON.stringify({ requestId, key: "fans.apply", body: {} }),
              available,
              () => Effect.void,
            );
            if (isUnresolvedSdkFrame(frame)) {
              return yield* Effect.fail(new StepFailure("unresolved", 503, "unknown"));
            }
            yield* Effect.promise(() =>
              recordDecodedTerminal(requestId, {
                transport: "bridge",
                ...(terminal ?? { bridgeReply: "invalid-touched" }),
                ...(wireEvidence ? { wireEvidence } : {}),
              }),
            );
            if (!terminal) {
              return yield* Effect.fail(new StepFailure("invalid touched", 502, "unknown"));
            }
            if (frame.verdict === "ok") return frame.result;
            if (frame.verdict === "cancelled") {
              return yield* Effect.fail(
                new StepFailure(frame.detail ?? "cancelled", 499, "cancelled"),
              );
            }
            return yield* Effect.fail(new StepFailure(frame.detail ?? "failed", 502, "failed"));
          }),
        ),
    }),
  );

  try {
    for (const nextMode of ["ok", "ok-bom", "failed", "cancelled", "invalid-touched"] as const) {
      mode = nextMode;
      const id = `c4-${nextMode}`;
      await f.journal.invoke(
        { id, key: "fans.apply", target: { kind: "host" }, input: {} },
        { caller: human, basis: null },
      );
      const settled = await f.journal.wait(id);
      const stepId = settled.steps[0]!.id;
      const raw = rawBodies.get(stepId)!;
      if (nextMode === "invalid-touched") {
        expect(settled.state).toBe("unknown");
        expect(f.commandRow(id)?.state).toBe("unknown");
        expect(f.attemptRow(id, stepId)).toMatchObject({
          state: "open",
          evidenceSha: null,
        });
      } else {
        const expected = nextMode === "ok" || nextMode === "ok-bom" ? "succeeded" : nextMode;
        expect(settled.state).toBe(expected);
        expect(f.attemptRow(id, stepId)).toMatchObject({
          state: expected,
          dispatchedMs: expect.any(Number),
          evidenceSha: sha256WireBytes(raw),
        });
      }
    }
  } finally {
    await f.dispose();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("C5: uncorroborated terminal (executor, forged token, and recover path) aborts writeJournal on CHECK/trigger and leaves command unknown (503), op_attempt(open, NULL)", async () => {
  // Q2: No public mint in @pe/host-internal/native-evidence, and no exported decodeBridgeWireReply.
  expect(Object.keys(nativeEvidencePublic).sort()).toEqual(["sha256WireBytes", "sha256WirePair"]);
  expect("decodeBridgeWireReply" in bridgeTransportModule).toBe(false);

  // 1. Direct writeJournal with a forged plain object cast as VerifiedNativeEvidence MUST abort.
  const directDir = await mkdtemp(join(tmpdir(), "p29-c5-direct-"));
  const directDb = openPeDb(join(directDir, "pe.db"));
  try {
    const forgedToken = {
      stepId: "s-forged",
      transport: "sdk",
      sha256: "f".repeat(64),
    } as never;
    const receipt = {
      schema: 1 as const,
      id: uuid(501),
      revision: 1,
      at: "2026-12-09T00:00:00Z",
      stamp: null,
      join: { actionId: uuid(502), requestId: uuid(503) },
      body: {
        kind: "action" as const,
        value: {
          id: "cmd-forged",
          key: "doc.save",
          state: "succeeded" as const,
          result: { ok: true },
          caller: human,
          basis: null,
          effects: [],
          consumes: [],
          claims: [],
          target: { kind: "host" as const },
          input: {},
          steps: [
            {
              id: "s-forged",
              key: "doc.save",
              kind: "native" as const,
              transport: "sdk" as const,
              input: {},
              dispatchedAt: "2026-12-09T00:00:00Z",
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
    } satisfies Receipt;
    await expect(
      writeJournal(directDb, {
        mappings: [],
        receipts: [{ receipt, stored: receipt }],
        stepEvidence: new Map([["s-forged", forgedToken]]),
        incarnation: directDb.incarnation,
        now: Date.now(),
      }),
    ).rejects.toThrow(/op_attempt_native_evidence/);
  } finally {
    directDb.close();
    await rm(directDir, { recursive: true, force: true });
  }

  // 2. Live executor & recover path attempting uncorroborated terminals (succeeded, failed, cancelled).
  const f = await withJournal("p29-c5-journal-", (key) =>
    command(simpleDef, z.null(), {
      bind: async () => ({ effects: [] }),
      run: (_ctx, execution) =>
        execution.step("native", "doc.save", {}, (stepId) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => markDispatched(stepId, "sdk"));
            if (key === "c5.exec-succeeded") return { ok: true };
            if (key === "c5.exec-failed")
              return yield* Effect.fail(new StepFailure("failed without wire", 502, "failed"));
            if (key === "c5.exec-cancelled")
              return yield* Effect.fail(
                new StepFailure("cancelled without wire", 499, "cancelled"),
              );
            return yield* Effect.fail(new StepFailure("lost", 503, "unknown"));
          }),
        ),
      recover: async (step) => ({
        // Attempts to settle succeeded WITHOUT a wire-minted token (no wireEvidence).
        step: { ...step, state: "succeeded", result: { forged: true } },
        evidence: { synthetic: true },
      }),
    }),
  );
  try {
    for (const id of ["c5.exec-succeeded", "c5.exec-failed", "c5.exec-cancelled"] as const) {
      await f.journal.invoke(
        { id, key: id, target: { kind: "host" }, input: {} },
        { caller: human, basis: null },
      );
      const settled = await f.journal.wait(id);
      expect(settled, id).toMatchObject({ state: "unknown", status: 503 });
      expect(f.commandRow(id)?.state, id).toBe("unknown");
      expect(f.attemptRow(id), id).toMatchObject({ state: "open", evidenceSha: null });
    }

    await f.journal.invoke(
      { id: "c5.recover", key: "c5.recover", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    const unknown = await f.journal.wait("c5.recover");
    expect(unknown).toMatchObject({ state: "unknown", status: 503 });
    const afterRecover = await f.journal.recover("c5.recover");
    expect(afterRecover).toMatchObject({ state: "unknown", status: 503 });
    expect(f.commandRow("c5.recover")?.state).toBe("unknown");
    expect(f.attemptRow("c5.recover")).toMatchObject({ state: "open", evidenceSha: null });
  } finally {
    await f.dispose();
  }
});

test("D2: recovered adoption needs both SDK process witnesses to match the recorded incarnation", async () => {
  const adopted = JSON.parse(replay("session-start"));
  const process = adopted.result.session.process;
  const step = {
    id: uuid(42),
    key: "instances.save.adopt",
    kind: "native",
    transport: "sdk",
    process,
    input: { argv: ["session", "start", "--pid", String(process.pid)] },
    state: "unknown",
    error: "Supervisor response lost",
    status: 503,
  } satisfies ActionStep;
  const receipt = { requestId: step.id, key: "session.start", verdict: "ok" };
  const response = { verdict: "ok", result: adopted.result, resolved: adopted.resolved };
  for (const [recorded, resolved, sessionProcess, expected] of [
    [undefined, response.resolved, process, "failed"],
    [process, { ...response.resolved, pid: process.pid + 1 }, process, "failed"],
    [process, response.resolved, { ...process, processStartUtc: "2026-10-15T00:00:00Z" }, "failed"],
    [process, response.resolved, process, "succeeded"],
  ] as const) {
    const wire = replay("op-result", {
      result: {
        requestId: step.id,
        state: "ok",
        receipt,
        response: {
          ...response,
          resolved,
          result: {
            ...response.result,
            session: { ...response.result.session, process: sessionProcess },
          },
        },
      },
    });
    const recovered = await withFakeSdkCli(
      () => wire,
      () => recoverSdkStep({ ...step, process: recorded }),
    );
    expect(recovered.step.state).toBe(expected);
    expect(verifiedEvidenceSha(step.id, recovered.wireEvidence, "sdk")).toBe(sha256WireBytes(wire));
  }
});

test("C6: start-recovery hashes pair(rawOpResult, rawSessionList) for both controlled-active and session.no-match, distinct from sha(step.result)", async () => {
  let listCase: "controlled-active" | "session.no-match" = "controlled-active";
  const wires = new Map<string, { op: string; list: string }>();

  const f = await withJournal("p29-c6-", () =>
    command(simpleDef, z.null(), {
      bind: async () => ({ effects: [] }),
      run: (_ctx, execution) =>
        execution.step(
          "native",
          "instances.start",
          {
            argv: ["session", "start", "--id", "acc-r1", "--request-id", SDK_REQUEST_ID, "--json"],
          },
          (stepId) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => markDispatched(stepId, "sdk"));
              return yield* Effect.fail(new StepFailure("process died", 503, "unknown"));
            }),
        ),
      recover: (step) => {
        const opWire = JSON.stringify({
          ...JSON.parse(replay("op-result")),
          result: { requestId: step.id, state: "abandoned" },
          diagnostics: [
            {
              code: "op.process-dead",
              data: { kind: "process", pid: null, processStartUtc: null, sessionId: null },
              detail: "supervisor exited",
              fix: null,
            },
          ],
          exitCode: 3,
        });
        const listObj = JSON.parse(replay("session-list"));
        const listWire =
          listCase === "controlled-active"
            ? JSON.stringify({
                ...listObj,
                result: { ...listObj.result, sessions: [listObj.result.sessions[0]] },
              })
            : JSON.stringify({
                ...listObj,
                result: null,
                diagnostics: [
                  { code: "session.no-match", data: null, detail: "no session acc-r1", fix: null },
                ],
                exitCode: 3,
              });
        wires.set(step.id, { op: opWire, list: listWire });
        return withFakeSdkCli(
          (args) => {
            if (args[0] === "op") return opWire;
            expect(args).toEqual(sessionListArgv({ id: "acc-r1" }));
            return listWire;
          },
          () => recoverSdkStep(step),
        );
      },
    }),
  );

  try {
    // (a) controlled-active -> succeeded with sha(pair(opWire, listWire))
    listCase = "controlled-active";
    await f.journal.invoke(
      { id: "c6-active", key: "c6.start", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await f.journal.wait("c6-active");
    const active = await f.journal.recover("c6-active");
    const activeStep = active.steps[0]!;
    expect(activeStep.state).toBe("succeeded");
    const activeWires = wires.get(activeStep.id)!;
    const expectedActiveSha = sha256WirePair(activeWires.op, activeWires.list);
    expect(f.attemptRow("c6-active", activeStep.id)).toMatchObject({
      state: "succeeded",
      evidenceSha: expectedActiveSha,
    });
    if (activeStep.state !== "succeeded") throw Error("Expected succeeded step");
    const projectedSha = createHash("sha256")
      .update(canonicalRouteInput(activeStep.result))
      .digest("hex");
    expect(expectedActiveSha).not.toBe(projectedSha);

    // (b) session.no-match -> failed with sha(pair(opWire, listWire))
    listCase = "session.no-match";
    await f.journal.invoke(
      { id: "c6-nomatch", key: "c6.start", target: { kind: "host" }, input: {} },
      { caller: human, basis: null },
    );
    await f.journal.wait("c6-nomatch");
    const noMatch = await f.journal.recover("c6-nomatch");
    const noMatchStep = noMatch.steps[0]!;
    expect(noMatchStep.state).toBe("failed");
    const noMatchWires = wires.get(noMatchStep.id)!;
    expect(f.attemptRow("c6-nomatch", noMatchStep.id)).toMatchObject({
      state: "failed",
      evidenceSha: sha256WirePair(noMatchWires.op, noMatchWires.list),
    });
  } finally {
    await f.dispose();
  }
});

test("C7: historical pre-slice pe.db opens cleanly, journalRows/list never re-judge historical rows, legacy cancelled keeps cancelled+NULL, and step 2 retirement preserves step 1 evidence_sha", async () => {
  const dir = await mkdtemp(join(tmpdir(), "p29-c7-"));
  const dbPath = join(dir, "pe.db");
  const preEpoch = "pre-slice-c7-epoch";
  const oldSdkSha = "2".repeat(64);
  const oldStep1Sha = "3".repeat(64);

  const mkPersisted = (
    cmdId: string,
    recId: string,
    state: "succeeded" | "cancelled" | "incomplete",
    steps: Record<string, unknown>[],
    extra: Record<string, unknown> = {},
  ) =>
    JSON.stringify(
      persistedReceiptSchema.parse({
        schema: 1,
        id: recId,
        revision: 1,
        at: "2026-12-08T12:00:00Z",
        stamp: null,
        join: { actionId: recId, requestId: recId },
        body: {
          kind: "action",
          value: {
            id: cmdId,
            key: String(steps[0]!.key),
            state,
            ...(state === "succeeded"
              ? { result: { ok: true } }
              : state === "cancelled"
                ? { error: "Revit cancelled", status: 499 }
                : { error: "retirement pending", status: 503, result: null }),
            caller: human,
            basis: null,
            effects: [],
            consumes: [],
            claims: [],
            target: { kind: "host" },
            input: {},
            steps,
            prepared: { state: "ready", value: null },
            recovery: [],
            retirements: "none",
            startedAt: "2026-12-08T12:00:00Z",
            ...extra,
          },
        },
      }),
    );

  // Seed pre-slice 0001 database with:
  // 1. Historical SDK succeeded row (no opReceipt, no sdkEnvelope)
  // 2. Legacy native bridge cancelled row (NULL evidence_sha)
  // 3. 2-step command whose step 1 is a settled native step and step 2 (work.retire) retires after upgrade
  mkdirSync(dirname(dbPath), { recursive: true });
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE _pe_migrations (id TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL);
    INSERT INTO _pe_migrations (id, applied_ms) VALUES ('0001_pe_db', 1000);
  `);
  raw.exec(preSliceDdl);
  raw.prepare("INSERT INTO kv (ns, key, value) VALUES ('meta', 'epoch', ?)").run(preEpoch);
  writeFileSync(`${dbPath}.epoch`, JSON.stringify({ version: 1, epoch: preEpoch }));

  const insertCmd = raw.prepare(`
    INSERT INTO command (id, receipt_id, revision, key, intent_sha, state, dispatched_ms, receipt_json, first_seq, created_ms, updated_ms)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 1000, 1000)
  `);
  const insertStep = raw.prepare(`
    INSERT INTO op_attempt (command_id, id, ord, kind, op_key, incarnation, state, dispatched_ms, evidence_sha)
    VALUES (?, ?, 0, 'native', ?, 'pre-slice-incarnation', ?, ?, ?)
  `);

  const sdkStep = {
    id: "hist-sdk-step",
    key: "instances.start",
    kind: "native",
    transport: "sdk",
    input: { argv: ["session", "start", "--request-id", "<request-id>", "--json"] },
    dispatchedAt: "2026-12-08T12:00:01Z",
    state: "succeeded",
    result: { state: "ok", id: "acc-r1" },
  };
  insertCmd.run(
    "hist-sdk",
    uuid(701),
    "instances.start",
    "a".repeat(64),
    "succeeded",
    1001,
    mkPersisted("hist-sdk", uuid(701), "succeeded", [sdkStep]),
    1,
  );
  insertStep.run("hist-sdk", sdkStep.id, sdkStep.key, "succeeded", 1001, oldSdkSha);

  const cancelledStep = {
    id: "hist-cancel-step",
    key: "fans.apply",
    kind: "native",
    transport: "bridge",
    input: {},
    dispatchedAt: "2026-12-08T12:00:02Z",
    state: "cancelled",
    error: "Revit cancelled",
    status: 499,
  };
  insertCmd.run(
    "hist-cancel",
    uuid(702),
    "fans.apply",
    "b".repeat(64),
    "cancelled",
    1002,
    mkPersisted("hist-cancel", uuid(702), "cancelled", [cancelledStep]),
    2,
  );
  insertStep.run("hist-cancel", cancelledStep.id, cancelledStep.key, "cancelled", 1002, null);

  const step1 = {
    id: "hist-2step-native",
    key: "fans.apply",
    kind: "native",
    transport: "bridge",
    bridgeReply: "touched",
    touched: { kind: "wrote", transactions: ["apply"], added: 1, modified: 0, deleted: 0 },
    input: {},
    dispatchedAt: "2026-12-08T12:00:03Z",
    state: "succeeded",
    result: { applied: true },
  };
  insertCmd.run(
    "hist-2step",
    uuid(703),
    "fans.apply",
    "c".repeat(64),
    "incomplete",
    1003,
    mkPersisted("hist-2step", uuid(703), "incomplete", [step1], {
      retirements: [],
    }),
    3,
  );
  insertStep.run("hist-2step", step1.id, step1.key, "succeeded", 1003, oldStep1Sha);

  // 4. Q3 partial: legacy dispatched cancelled native step with NULL evidence_sha + pending retirement.
  const cancelledSiblingStep = {
    id: "hist-2step-cancel-native",
    key: "fans.apply",
    kind: "native",
    transport: "bridge",
    bridgeReply: "touched",
    touched: { kind: "wrote", transactions: ["apply"], added: 1, modified: 0, deleted: 0 },
    input: {},
    dispatchedAt: "2026-12-08T12:00:04Z",
    state: "cancelled",
    error: "Revit cancelled",
    status: 499,
  };
  insertCmd.run(
    "hist-2step-cancel",
    uuid(704),
    "fans.apply",
    "d".repeat(64),
    "incomplete",
    1004,
    mkPersisted("hist-2step-cancel", uuid(704), "incomplete", [cancelledSiblingStep], {
      retirements: [],
    }),
    4,
  );
  insertStep.run(
    "hist-2step-cancel",
    cancelledSiblingStep.id,
    cancelledSiblingStep.key,
    "cancelled",
    1004,
    null,
  );
  raw.close();

  const scope = Scope.makeUnsafe();
  let step1EvidenceAfterUpgrade: string | null = null;
  try {
    const db = openPeDb(dbPath);
    try {
      expect(db.admission()).toEqual({ open: true });
      // SQL rows preserved across 0003 + 0004:
      expect(
        db.db
          .select({ state: commandTable.state })
          .from(commandTable)
          .where(eq(commandTable.id, "hist-sdk"))
          .get(),
      ).toEqual({ state: "succeeded" });
      expect(
        db.db
          .select({ state: opAttempt.state, evidenceSha: opAttempt.evidenceSha })
          .from(opAttempt)
          .where(eq(opAttempt.id, "hist-sdk-step"))
          .get(),
      ).toEqual({ state: "succeeded", evidenceSha: oldSdkSha });
      expect(
        db.db
          .select({ state: commandTable.state })
          .from(commandTable)
          .where(eq(commandTable.id, "hist-cancel"))
          .get(),
      ).toEqual({ state: "cancelled" });
      expect(
        db.db.select().from(opAttempt).where(eq(opAttempt.id, "hist-cancel-step")).get(),
      ).toMatchObject({ state: "cancelled", evidenceSha: null });
      step1EvidenceAfterUpgrade =
        db.db
          .select({ evidenceSha: opAttempt.evidenceSha })
          .from(opAttempt)
          .where(and(eq(opAttempt.commandId, "hist-2step"), eq(opAttempt.id, "hist-2step-native")))
          .get()?.evidenceSha ?? null;
      expect(step1EvidenceAfterUpgrade).toBe(oldStep1Sha);

      // journalRows returns stored outcomes, NEVER unknown/503:
      const byId = new Map(
        journalRows(db).receipts.flatMap((r) =>
          r.body.kind === "action" ? [[r.body.value.id, r.body.value] as const] : [],
        ),
      );
      expect(byId.get("hist-sdk")?.state).toBe("succeeded");
      expect(byId.get("hist-cancel")?.state).toBe("cancelled");
      expect(byId.get("hist-2step")?.state).toBe("incomplete");
      expect(byId.get("hist-2step-cancel")?.state).toBe("incomplete");
    } finally {
      db.close();
    }

    // Open through ActionJournal: list returns stored outcomes, and step 2 retirement preserves step 1's evidence_sha!
    const journal = Context.get(
      await settle(Layer.buildWithScope(ActionJournalService.live(null, stateFixture(dir)), scope)),
      ActionJournalService,
    );
    journal.bindCommands({
      probe: async () => null,
      resolve: () =>
        command(simpleDef, z.null(), {
          bind: async () => ({ effects: [] }),
          run: () => Effect.succeed(null),
          retire: () => [],
        }),
    });

    const listed = new Map((await journal.list()).map((r) => [r.id, r]));
    expect(listed.get("hist-sdk")?.state).toBe("succeeded");
    expect(listed.get("hist-cancel")?.state).toBe("cancelled");
    expect(listed.get("hist-2step")?.state).toBe("incomplete");
    expect(listed.get("hist-2step-cancel")?.state).toBe("incomplete");

    // Step 2 (work.retire) commits after upgrade via recover():
    const retired = await journal.recover("hist-2step");
    expect(retired.steps.map((s) => `${s.key}:${s.state}`)).toEqual([
      "fans.apply:succeeded",
      "work.retire:succeeded",
    ]);

    // Step 1's evidence_sha MUST be preserved verbatim across the sibling step 2 upsert!
    const step1After = peDbFixture(dir)
      .db.select()
      .from(opAttempt)
      .where(and(eq(opAttempt.commandId, "hist-2step"), eq(opAttempt.id, "hist-2step-native")))
      .get();
    expect(step1After).toMatchObject({
      state: "succeeded",
      dispatchedMs: 1003,
      evidenceSha: step1EvidenceAfterUpgrade,
    });

    // Q3 partial: legacy dispatched cancelled sibling with NULL evidence_sha allows step 2
    // retirement without rewriting the legacy row!
    const retiredCancel = await journal.recover("hist-2step-cancel");
    expect(retiredCancel.steps.map((s) => `${s.key}:${s.state}`)).toEqual([
      "fans.apply:cancelled",
      "work.retire:succeeded",
    ]);
    const cancelSiblingAfter = peDbFixture(dir)
      .db.select()
      .from(opAttempt)
      .where(
        and(
          eq(opAttempt.commandId, "hist-2step-cancel"),
          eq(opAttempt.id, "hist-2step-cancel-native"),
        ),
      )
      .get();
    expect(cancelSiblingAfter).toMatchObject({
      state: "cancelled",
      dispatchedMs: 1004,
      evidenceSha: null,
    });
  } finally {
    await settle(Scope.close(scope, Exit.void));
    await rm(dir, { recursive: true, force: true });
  }
});

test("P58: pre-existing open attempt with NULL evidence cannot settle to a terminal state without a wire token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "p29-p58-legacy-open-"));
  const dbPath = join(dir, "pe.db");
  const preEpoch = "pre-slice-p58-epoch";
  const openStepBase = {
    id: "legacy-open-step",
    key: "fans.apply",
    kind: "native" as const,
    transport: "bridge" as const,
    bridgeReply: "touched" as const,
    touched: { kind: "wrote" as const, transactions: ["apply"], added: 1, modified: 0, deleted: 0 },
    input: {},
    dispatchedAt: "2026-12-08T12:00:05Z",
  };
  const openStep = {
    ...openStepBase,
    state: "unknown" as const,
    error: "host crashed mid-step",
    status: 503,
  };
  const initialStored = persistedReceiptSchema.parse({
    schema: 1,
    id: uuid(801),
    revision: 1,
    at: "2026-12-08T12:00:05Z",
    stamp: null,
    join: { actionId: uuid(801), requestId: uuid(801) },
    body: {
      kind: "action",
      value: {
        id: "legacy-open-cmd",
        key: "fans.apply",
        state: "unknown",
        error: "host crashed mid-step",
        status: 503,
        caller: human,
        basis: null,
        effects: [],
        consumes: [],
        claims: [],
        target: { kind: "host" },
        input: {},
        steps: [openStep],
        prepared: { state: "ready", value: null },
        recovery: [],
        retirements: "none",
        startedAt: "2026-12-08T12:00:05Z",
      },
    },
  });

  mkdirSync(dirname(dbPath), { recursive: true });
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE _pe_migrations (id TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL);
    INSERT INTO _pe_migrations (id, applied_ms) VALUES ('0001_pe_db', 1000);
  `);
  raw.exec(preSliceDdl);
  raw.prepare("INSERT INTO kv (ns, key, value) VALUES ('meta', 'epoch', ?)").run(preEpoch);
  writeFileSync(`${dbPath}.epoch`, JSON.stringify({ version: 1, epoch: preEpoch }));
  raw
    .prepare(
      `INSERT INTO command (id, receipt_id, revision, key, intent_sha, state, dispatched_ms, receipt_json, first_seq, created_ms, updated_ms)
       VALUES (?, ?, 1, 'fans.apply', ?, 'unknown', 1005, ?, 1, 1000, 1000)`,
    )
    .run("legacy-open-cmd", uuid(801), "e".repeat(64), JSON.stringify(initialStored));
  raw
    .prepare(
      `INSERT INTO op_attempt (command_id, id, ord, kind, op_key, incarnation, state, dispatched_ms, evidence_sha)
       VALUES ('legacy-open-cmd', 'legacy-open-step', 0, 'native', 'fans.apply', 'pre-slice-incarnation', 'open', 1005, NULL)`,
    )
    .run();
  raw.close();

  const db = openPeDb(dbPath);
  try {
    expect(db.admission()).toEqual({ open: true });
    // Collapsed 0002 migration never synthesizes or overwrites evidence on pre-existing rows.
    expect(
      db.db
        .select({ state: opAttempt.state, evidenceSha: opAttempt.evidenceSha })
        .from(opAttempt)
        .where(
          and(eq(opAttempt.commandId, "legacy-open-cmd"), eq(opAttempt.id, "legacy-open-step")),
        )
        .get(),
    ).toEqual({ state: "open", evidenceSha: null });

    for (const terminalState of ["succeeded", "failed", "cancelled"] as const) {
      const terminalReceipt = {
        schema: 1 as const,
        id: uuid(terminalState === "succeeded" ? 802 : terminalState === "failed" ? 803 : 804),
        revision: 2,
        at: "2026-12-09T00:00:00Z",
        stamp: null,
        join: { actionId: uuid(801), requestId: uuid(801) },
        body: {
          kind: "action" as const,
          value: {
            id: "legacy-open-cmd",
            key: "fans.apply",
            ...(terminalState === "succeeded"
              ? { state: "succeeded" as const, result: { applied: true } }
              : terminalState === "failed"
                ? { state: "failed" as const, error: "forged fail", status: 502 }
                : { state: "cancelled" as const, error: "forged cancel", status: 499 }),
            caller: human,
            basis: null,
            effects: [],
            consumes: [],
            claims: [],
            target: { kind: "host" as const },
            input: {},
            steps: [
              terminalState === "succeeded"
                ? {
                    ...openStepBase,
                    state: "succeeded" as const,
                    result: { applied: true },
                  }
                : terminalState === "failed"
                  ? {
                      ...openStepBase,
                      state: "failed" as const,
                      error: "forged fail",
                      status: 502,
                    }
                  : {
                      ...openStepBase,
                      state: "cancelled" as const,
                      error: "forged cancel",
                      status: 499,
                    },
            ],
            prepared: { state: "ready" as const, value: null },
            recovery: [],
            retirements: "none" as const,
            startedAt: "2026-12-08T12:00:05Z",
          },
        },
      } satisfies Receipt;

      await expect(
        writeJournal(db, {
          mappings: [],
          receipts: [{ receipt: terminalReceipt, stored: terminalReceipt }],
          incarnation: db.incarnation,
          now: Date.now(),
        }),
        terminalState,
      ).rejects.toThrow(
        /op_attempt_native_evidence|op_attempt_native_cancelled_evidence|CHECK constraint failed:.*evidence_sha IS NOT NULL/,
      );

      // Both op_attempt and command remain unchanged after the aborted transition.
      expect(
        db.db
          .select({ state: opAttempt.state, evidenceSha: opAttempt.evidenceSha })
          .from(opAttempt)
          .where(
            and(eq(opAttempt.commandId, "legacy-open-cmd"), eq(opAttempt.id, "legacy-open-step")),
          )
          .get(),
        terminalState,
      ).toEqual({ state: "open", evidenceSha: null });
      expect(
        db.db
          .select({ state: commandTable.state })
          .from(commandTable)
          .where(eq(commandTable.id, "legacy-open-cmd"))
          .get(),
        terminalState,
      ).toEqual({ state: "unknown" });
    }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("P58: pre-existing open attempt carrying a legacy digest cannot reuse it to settle a new terminal without a wire token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "p29-p58-legacy-digest-"));
  const dbPath = join(dir, "state", "pe.db");
  const preEpoch = "55555555-5555-4555-8555-555555555555";
  const legacyDigest = "9".repeat(64);
  const openStepBase = {
    id: "legacy-digest-open-step",
    key: "fans.apply",
    kind: "native" as const,
    transport: "bridge" as const,
    input: {},
    dispatchedAt: "2026-12-08T12:00:06Z",
  };
  const initialStored = persistedReceiptSchema.parse({
    schema: 1,
    id: uuid(811),
    revision: 1,
    at: "2026-12-08T12:00:06Z",
    stamp: null,
    join: { actionId: uuid(811), requestId: uuid(811) },
    body: {
      kind: "action",
      value: {
        id: "legacy-digest-open-cmd",
        key: "fans.apply",
        state: "unknown",
        error: "host crashed",
        status: 503,
        caller: human,
        basis: null,
        effects: [],
        consumes: [],
        claims: [],
        target: { kind: "host" },
        input: {},
        steps: [
          {
            ...openStepBase,
            state: "unknown",
            error: "host crashed",
            status: 503,
          },
        ],
        prepared: { state: "ready", value: null },
        recovery: [],
        retirements: "none",
        startedAt: "2026-12-08T12:00:06Z",
      },
    },
  });

  mkdirSync(dirname(dbPath), { recursive: true });
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE _pe_migrations (id TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL);
    INSERT INTO _pe_migrations (id, applied_ms) VALUES ('0001_pe_db', 1000);
  `);
  raw.exec(preSliceDdl);
  raw.prepare("INSERT INTO kv (ns, key, value) VALUES ('meta', 'epoch', ?)").run(preEpoch);
  writeFileSync(`${dbPath}.epoch`, JSON.stringify({ version: 1, epoch: preEpoch }));
  raw
    .prepare(
      `INSERT INTO command (id, receipt_id, revision, key, intent_sha, state, dispatched_ms, receipt_json, first_seq, created_ms, updated_ms)
       VALUES (?, ?, 1, 'fans.apply', ?, 'unknown', 1006, ?, 1, 1000, 1000)`,
    )
    .run("legacy-digest-open-cmd", uuid(811), "f".repeat(64), JSON.stringify(initialStored));
  raw
    .prepare(
      `INSERT INTO op_attempt (command_id, id, ord, kind, op_key, incarnation, state, dispatched_ms, evidence_sha)
       VALUES ('legacy-digest-open-cmd', 'legacy-digest-open-step', 0, 'native', 'fans.apply', 'pre-slice-incarnation', 'open', 1006, ?)`,
    )
    .run(legacyDigest);
  raw.close();

  const db = openPeDb(dbPath);
  try {
    expect(db.admission()).toEqual({ open: true });
    expect(
      db.db
        .select({ state: opAttempt.state, evidenceSha: opAttempt.evidenceSha })
        .from(opAttempt)
        .where(
          and(
            eq(opAttempt.commandId, "legacy-digest-open-cmd"),
            eq(opAttempt.id, "legacy-digest-open-step"),
          ),
        )
        .get(),
    ).toEqual({ state: "open", evidenceSha: legacyDigest });

    for (const terminalState of ["succeeded", "failed", "cancelled"] as const) {
      const terminalReceipt = {
        schema: 1 as const,
        id: uuid(terminalState === "succeeded" ? 812 : terminalState === "failed" ? 813 : 814),
        revision: 2,
        at: "2026-12-09T00:00:00Z",
        stamp: null,
        join: { actionId: uuid(811), requestId: uuid(811) },
        body: {
          kind: "action" as const,
          value: {
            id: "legacy-digest-open-cmd",
            key: "fans.apply",
            ...(terminalState === "succeeded"
              ? { state: "succeeded" as const, result: { applied: true } }
              : terminalState === "failed"
                ? { state: "failed" as const, error: "forged fail", status: 502 }
                : { state: "cancelled" as const, error: "forged cancel", status: 499 }),
            caller: human,
            basis: null,
            effects: [],
            consumes: [],
            claims: [],
            target: { kind: "host" as const },
            input: {},
            steps: [
              terminalState === "succeeded"
                ? {
                    ...openStepBase,
                    state: "succeeded" as const,
                    result: { applied: true },
                  }
                : terminalState === "failed"
                  ? {
                      ...openStepBase,
                      state: "failed" as const,
                      error: "forged fail",
                      status: 502,
                    }
                  : {
                      ...openStepBase,
                      state: "cancelled" as const,
                      error: "forged cancel",
                      status: 499,
                    },
            ],
            prepared: { state: "ready" as const, value: null },
            recovery: [],
            retirements: "none" as const,
            startedAt: "2026-12-08T12:00:06Z",
          },
        },
      } satisfies Receipt;

      await expect(
        writeJournal(db, {
          mappings: [],
          receipts: [{ receipt: terminalReceipt, stored: terminalReceipt }],
          incarnation: db.incarnation,
          now: Date.now(),
        }),
        terminalState,
      ).rejects.toThrow(
        /op_attempt_native_evidence|op_attempt_native_cancelled_evidence|CHECK constraint failed:.*evidence_sha IS NOT NULL/,
      );

      // The open attempt and command stay non-terminal with the legacy digest untouched.
      expect(
        db.db
          .select({ state: opAttempt.state, evidenceSha: opAttempt.evidenceSha })
          .from(opAttempt)
          .where(
            and(
              eq(opAttempt.commandId, "legacy-digest-open-cmd"),
              eq(opAttempt.id, "legacy-digest-open-step"),
            ),
          )
          .get(),
        terminalState,
      ).toEqual({ state: "open", evidenceSha: legacyDigest });
      expect(
        db.db
          .select({ state: commandTable.state })
          .from(commandTable)
          .where(eq(commandTable.id, "legacy-digest-open-cmd"))
          .get(),
        terminalState,
      ).toEqual({ state: "unknown" });
    }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("P58: verifiedEvidenceSha returns null for a raw 64-hex string instead of a registry token", () => {
  const rawHex = "3184370e8e8abd6521f84e9bd3f59e6eedb7a358a36b4dc34a657f3fb696f4c7";
  expect(Reflect.apply(verifiedEvidenceSha, undefined, ["step-1", rawHex])).toBeNull();
  expect(Reflect.apply(verifiedEvidenceSha, undefined, ["step-1", rawHex, "bridge"])).toBeNull();
  expect(
    Reflect.apply(verifiedEvidenceSha, undefined, ["step-1", "a".repeat(64), "sdk"]),
  ).toBeNull();
  expect(
    Reflect.apply(verifiedEvidenceSha, undefined, [
      "step-1",
      { stepId: "step-1", transport: "bridge", sha256: rawHex },
    ]),
  ).toBeNull();
});
