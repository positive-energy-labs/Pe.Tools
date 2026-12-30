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
  RevitAgentClient,
  RevitAgentRpcError,
  RevitRequestNotSentError,
  unwrapOpResult,
} from "@positive-energy/revit-client/client";
import { ERROR_CODES, type OpEnvelope } from "@positive-energy/revit-client/protocol";
import { Context, Effect, Layer, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  createInMemoryTestLayer,
  makeOpEnvelope,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { classifyOperatorRpcFailure } from "../src/local/contributions.ts";
import { transportLostForError } from "../src/local/revit-transport.ts";
import { effectTest } from "./effect-test.ts";

const SESSION: RevitSessionRef = {
  sessionId: "s-beta3",
  sdkSessionId: "s-beta3",
  year: 2026,
  buildStamp: "beta3-stamp",
  process: { id: 4242, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-beta3" },
  selector: { lane: "dev", serviceName: "s-beta3", sourceRoot: null, installedRoot: null },
};

describe("Pe.Revit.Sdk 2.0.0-beta.3 Host transport contracts", () => {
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
