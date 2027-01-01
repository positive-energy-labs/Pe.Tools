import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { nativeRequestSchema } from "@pe/host-contracts/native-schemas";
import {
  BlobStore,
  RevitFleet,
  RevitTransport,
  sha256Hex,
  type RevitRoster,
  type RevitSessionRef,
} from "@pe/host-core";
import { fleetLayer } from "@pe/host-core/fleet";
import {
  operationRpcTimeoutMs,
  RevitAgentClient,
  RevitAgentRpcError,
  RevitRequestNotSentError,
  unwrapOpResult,
} from "@positive-energy/sdk-client/client";
import { ERROR_CODES, OPERATIONS, type OpEnvelope } from "@positive-energy/sdk-client/protocol";
import { Context, Effect, Layer, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  createInMemoryTestLayer,
  makeOpEnvelope,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { fakeSdk } from "../../../tests/isolated-home/fake-sdk.ts";
import { classifyOperatorRpcFailure } from "../src/local/contributions.ts";
import { memberRequest, memberReply, transportLostForError } from "../src/local/revit-transport.ts";
import { effectTest } from "./effect-test.ts";

const SESSION: RevitSessionRef = {
  sessionId: "s-beta3",
  sdkSessionId: "s-beta3",
  year: 2026,
  buildStamp: "beta3-stamp",
  process: { id: 4242, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-beta3" },
  selector: { lane: "dev", serviceName: "s-beta3", sourceRoot: null, installedRoot: null },
};

describe("PeSdk 2.0.0-beta.3 Host transport contracts", () => {
  test("classifies RevitRequestNotSentError as not-sent and refused pre-effect", async () => {
    const client = new RevitAgentClient({ expectedProductId: "Pe.Tools", maxFrameBytes: 64 });
    await client.close();

    let caught: unknown;
    try {
      await client.invokeOp({
        requestId: "req-closed",
        opName: "ducts.apply",
        input: { value: 1 },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RevitRequestNotSentError);
    if (!(caught instanceof RevitRequestNotSentError)) {
      throw new Error("Expected RevitRequestNotSentError");
    }
    const notSent = transportLostForError(SESSION.sessionId, caught);
    expect(notSent.sent).toBe("not-sent");
    expect(classifyOperatorRpcFailure(caught, "req-closed")).toEqual({
      kind: "refused",
      message: caught.message,
    });

    const generic = transportLostForError(SESSION.sessionId, new Error("pipe broken mid-write"));
    expect(generic.sent).toBe("uncertain");
  });

  effectTest("RevitFleet refuses RevitRequestNotSentError without polling getOp", () =>
    Effect.gen(function* () {
      const mem = createInMemoryTestLayer();
      let invokeCalls = 0;
      let getOpCalls = 0;

      const customTransport = Layer.succeed(
        RevitTransport,
        RevitTransport.of({
          roster: Stream.succeed<RevitRoster>({ sessions: [SESSION], complete: true }),
          invokeOp: (sessionId) => {
            invokeCalls += 1;
            return Effect.fail(
              transportLostForError(
                sessionId,
                new RevitRequestNotSentError("request exceeds frame limit"),
              ),
            );
          },
          getOp: (sessionId) => {
            getOpCalls += 1;
            return Effect.fail(transportLostForError(sessionId, new Error("should not poll")));
          },
          cancelOp: (sessionId) =>
            Effect.fail(transportLostForError(sessionId, new Error("unused"))),
          listDocs: () => Effect.succeed([]),
          events: () => Stream.never,
        }),
      );

      const ctx = yield* Layer.build(
        fleetLayer.pipe(Layer.provide(Layer.merge(mem.layer, customTransport))),
      );
      const fleet = Context.get(ctx, RevitFleet);
      yield* fleet.events.pipe(
        Stream.filter((e) => e.type === "roster" && e.roster.sessions.length === 1),
        Stream.runHead,
      );

      const dispatched = yield* fleet.dispatch({
        requestId: "req-not-sent",
        sessionId: SESSION.sessionId,
        key: "ducts.apply",
        body: { ok: true },
        target: null,
        intentSha: sha256Hex("req-not-sent"),
        via: "command",
      });

      expect(dispatched.outcome.kind).toBe("refused");
      expect(invokeCalls).toBe(1);
      expect(getOpCalls).toBe(0);
    }),
  );

  effectTest(
    "treats committed responseAvailability=unavailable / RESPONSE_TOO_LARGE as terminal without retry or poll",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer();
        let invokeCalls = 0;
        let getOpCalls = 0;

        const oversizedCommitted: OpEnvelope = makeOpEnvelope({
          requestId: "req-too-large",
          opName: "ducts.apply",
          verdict: "committed",
          effectKnowledge: "confirmed",
          responseAvailability: "unavailable",
          result: null,
          error: {
            code: ERROR_CODES.RESPONSE_TOO_LARGE,
            message: "Reply exceeded frame limit",
            retryable: false,
          },
        });

        const customTransport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.succeed<RevitRoster>({ sessions: [SESSION], complete: true }),
            invokeOp: () => {
              invokeCalls += 1;
              return Effect.succeed(oversizedCommitted);
            },
            getOp: (sessionId) => {
              getOpCalls += 1;
              return Effect.fail(transportLostForError(sessionId, new Error("should not poll")));
            },
            cancelOp: (sessionId) =>
              Effect.fail(transportLostForError(sessionId, new Error("unused"))),
            listDocs: () => Effect.succeed([]),
            events: () => Stream.never,
          }),
        );

        const ctx = yield* Layer.build(
          fleetLayer.pipe(Layer.provideMerge(Layer.merge(mem.layer, customTransport))),
        );
        const fleet = Context.get(ctx, RevitFleet);
        const blobs = Context.get(ctx, BlobStore);
        yield* fleet.events.pipe(
          Stream.filter((e) => e.type === "roster" && e.roster.sessions.length === 1),
          Stream.runHead,
        );

        const dispatched = yield* fleet.dispatch({
          requestId: "req-too-large",
          sessionId: SESSION.sessionId,
          key: "ducts.apply",
          body: { ok: true },
          target: null,
          intentSha: sha256Hex("req-too-large"),
          via: "command",
        });

        expect(invokeCalls).toBe(1);
        expect(getOpCalls).toBe(0);
        expect(dispatched.outcome).toMatchObject({
          kind: "unknown",
          dispatched: true,
        });
        if (dispatched.outcome.kind === "unknown") {
          expect(dispatched.outcome.message).toContain("RESPONSE_TOO_LARGE");
        }
        expect(dispatched.evidence).not.toBeNull();
        if (!dispatched.evidence) {
          throw new Error("Expected stored wire evidence");
        }
        const storedBytes = yield* blobs.get(dispatched.evidence.sha256);
        expect(storedBytes).not.toBeNull();

        let unwrapErr: unknown;
        try {
          unwrapOpResult(oversizedCommitted, z.object({}));
        } catch (error) {
          unwrapErr = error;
        }
        expect(unwrapErr).toBeInstanceOf(RevitAgentRpcError);
        const stepOutcome = classifyOperatorRpcFailure(unwrapErr, "req-too-large");
        expect(stepOutcome).toMatchObject({
          kind: "unknown",
          dispatched: true,
        });
        if (stepOutcome.kind === "unknown") {
          expect(stepOutcome.message).toContain("RESPONSE_TOO_LARGE");
        }
      }),
  );
});

test("pe.run preserves request identity, the reviewed fence, metadata and the reply receipt", async () => {
  const request = {
    expectedProductId: "Pe.Tools",
    requestId: "reviewed-1",
    timeoutMs: 600_000,
    opName: "revit.apply.parameter-values",
    input: { edits: [] },
    metadata: { changeRevision: 3, via: "edit" },
    expectedFence: {
      documentKeyId: "doc",
      openSequence: 1,
      openIncarnationId: "inc",
      revisionSequence: 4,
      keyEpoch: 2,
    },
  };
  expect(memberRequest(request)).toEqual({
    ...request,
    opName: "pe.run",
    input: {
      mode: "commit",
      member: "cs:Pe.App.Host.ParameterBridgeOps.Apply",
      input: request.input,
    },
  });
  expect(memberRequest({ ...request, opName: "missing" })).toBeUndefined();
  const folder = await mkdtemp(join(tmpdir(), "run-wire-"));
  try {
    const artifactPath = join(folder, "result.json"),
      bytes = Buffer.from('{"applied":true}');
    await writeFile(artifactPath, bytes);
    const resultArtifact = {
      artifactPath,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const envelope = makeOpEnvelope({
      requestId: request.requestId,
      opName: "pe.run",
      verdict: "committed",
      effectKnowledge: "confirmed",
      result: { runId: request.requestId, verdict: "ok", resultArtifact },
      metadata: { nativeEvidence: { revision: 4 }, touched: { kind: "wrote" } },
    });
    expect(await memberReply(envelope, request.opName)).toEqual({
      ...envelope,
      opName: request.opName,
      result: { applied: true },
    });
    await expect(memberReply({ ...envelope, requestId: "another" })).rejects.toThrow("identity");
    await writeFile(artifactPath, Buffer.alloc(bytes.length));
    await expect(memberReply(envelope)).rejects.toThrow("SHA-256");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("pure diffs use read and rollback operations use pe.run preview", () => {
  const base = {
    expectedProductId: "Pe.Tools",
    requestId: "ws-read-1",
    input: {},
  };
  for (const opName of ["revit.matrix.loaded-families", "families.plan"]) {
    const wire = memberRequest({ ...base, opName });
    expect(wire?.opName).toBe("pe.run");
    expect(wire?.input).toMatchObject({ mode: "read" });
  }
  for (const opName of ["family.look", "family.loadTest"])
    expect(memberRequest({ ...base, opName })?.input).toMatchObject({ mode: "preview" });
  const sourcePreview = {
    ...base,
    opName: "pe.run",
    input: { source: "WriteLine(1);", mode: "preview" },
  };
  expect(memberRequest(sourcePreview)).toEqual(sourcePreview);
});

test("scripting.execute keeps allowIrreversible false by default and forwards explicit opt-in including document-profiler SaveVariant", async () => {
  const base = {
    expectedProductId: "Pe.Tools",
    requestId: "script-irrev-1",
    opName: "scripting.execute",
  };
  const guarded = memberRequest({ ...base, input: { scriptContent: "WriteLine(1);" } });
  expect(guarded?.input).toEqual({
    mode: "commit",
    member: "cs:Pe.Revit.Scripting.Transport.ScriptingBridgeMessageHandler.Execute",
    input: { scriptContent: "WriteLine(1);" },
  });

  const optIn = memberRequest({
    ...base,
    input: { sourcePath: "src/SaveVariant.cs", allowIrreversible: true },
  });
  expect(optIn?.input).toEqual({
    mode: "commit",
    allowIrreversible: true,
    member: "cs:Pe.Revit.Scripting.Transport.ScriptingBridgeMessageHandler.Execute",
    input: { sourcePath: "src/SaveVariant.cs", allowIrreversible: true },
  });

  const conflicting = memberRequest({
    ...base,
    input: { scriptContent: "WriteLine(1);", rollback: true, allowIrreversible: true },
  });
  expect(conflicting?.input).toEqual({
    mode: "commit",
    member: "cs:Pe.Revit.Scripting.Transport.ScriptingBridgeMessageHandler.Execute",
    input: { scriptContent: "WriteLine(1);", rollback: true, allowIrreversible: true },
  });

  expect(
    nativeRequestSchema("scripting.execute").safeParse({
      sourcePath: "src/SaveVariant.cs",
      allowIrreversible: true,
    }).success,
  ).toBe(true);

  const profilerHtml = await readFile(
    resolve(
      import.meta.dirname,
      "../../../../examples/pods/document-profiler/pages/profile/index.html",
    ),
    "utf8",
  );
  expect(profilerHtml).toMatch(/src\/SaveVariant\.cs[\s\S]{0,200}allowIrreversible:\s*true/);
  expect(profilerHtml).toMatch(/run\.allowIrreversible\s*\?\s*\{\s*allowIrreversible:\s*true\s*\}/);
});

test("docs.save_fork uses its generated 300s deadline and survives a fork save slower than client defaultTimeoutMs", async () => {
  expect(OPERATIONS["docs.save_fork"].defaultTimeoutMs).toBe(300_000);
  expect(operationRpcTimeoutMs("docs.save_fork", null, 60_000)).toBe(310_000);
  expect(operationRpcTimeoutMs("docs.save_fork", null, 150)).toBe(310_000);

  const dir = await mkdtemp(join(tmpdir(), "pe-save-fork-deadline-"));
  const forkPath = join(dir, "fork.rvt");
  const sdk = fakeSdk(dir);
  sdk.say({
    replies: {
      "op:docs.save_fork": {
        waitMs: 500,
        result: makeOpEnvelope({
          requestId: "req-save-fork",
          opName: "docs.save_fork",
          verdict: "committed",
          effectKnowledge: "confirmed",
          result: {
            sourceDocumentKeyId: "doc-1",
            forkPath,
            forkSha256: "a".repeat(64),
          },
        }),
      },
    },
  });
  const client = new RevitAgentClient({
    cliBinary: join(sdk.bin, "dotnet"),
    cliPrefixArgs: ["tool", "run", "pe-sdk", "--"],
    expectedProductId: "Pe.Tools",
    defaultTimeoutMs: 150,
    env: { PATH: sdk.path },
  });
  try {
    const started = Date.now();
    const saved = await client.forPipe("pe-sdk-test", "Pe.Tools").saveFork({
      documentKeyId: "doc-1",
      targetPath: join(dir, "fork.rvt"),
      expectedFence: {
        documentKeyId: "doc-1",
        openSequence: 1,
        openIncarnationId: "inc-1",
        revisionSequence: 1,
      },
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(450);
    expect(saved).toMatchObject({
      sourceDocumentKeyId: "doc-1",
      forkPath: join(dir, "fork.rvt"),
    });
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
