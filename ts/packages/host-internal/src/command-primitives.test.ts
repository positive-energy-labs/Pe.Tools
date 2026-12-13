/**
 * Zero-mock witnesses for `nativeStep` document target forwarding on `Read`-effect steps (D-011).
 */
import { documentKeySchema, type DocumentActTarget } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";
import {
  nativeStep,
  StepFailure,
  type CommandFleet,
  type CommandFleetRoster,
} from "./command-primitives.ts";
import { effectTest } from "./tests/effect-test.ts";

const DOC_KEY = documentKeySchema.parse("doc-d011-primitives");
const DOC_ACT: DocumentActTarget = {
  key: DOC_KEY,
  fence: { incarnationId: "inc-d011", openId: "open-d011", keyEpoch: 3 },
};

const makeRoster = (): CommandFleetRoster => ({
  sessions: [
    {
      sessionId: "revit-d011",
      process: { id: 4242, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-d011" },
      year: 2026,
      sdkSessionId: "sdk-d011",
      buildStamp: "test",
      selector: { lane: "dev", serviceName: "test", sourceRoot: null, installedRoot: null },
    },
  ],
  documents: [
    {
      sessionId: "revit-d011",
      act: DOC_ACT,
      title: "SnowdonHVAC.rvt",
      isActive: true,
      changeRevision: 4,
      epoch: { ...DOC_ACT.fence, changeRevision: 4, fleetId: "test", writeSeq: 0, closedSeq: 0 },
      isFamilyDocument: false,
    },
  ],
  complete: true,
});

describe("nativeStep document target forwarding (D-011)", () => {
  effectTest(
    "forwards matched.act (with fence.openId) when target.key is set and target.act is null (Read-effect steps like ducts.apply.plan)",
    () =>
      Effect.gen(function* () {
        const dispatched: Array<{
          readonly key: string;
          readonly sessionId: string;
          readonly target: DocumentActTarget | null;
        }> = [];
        const fleet: CommandFleet = {
          roster: Effect.succeed(makeRoster()),
          dispatch: (attempt) => {
            dispatched.push({
              key: attempt.key,
              sessionId: attempt.sessionId,
              target: attempt.target,
            });
            if (!attempt.target?.fence.openId) {
              return Effect.succeed({
                outcome: {
                  kind: "failed",
                  status: 409,
                  message: "This operation requires a document target: pass --doc <openId>.",
                },
                ranOn: null,
                evidence: null,
              });
            }
            return Effect.succeed({
              outcome: { kind: "succeeded", result: { previewOnly: true, writes: [] } },
              ranOn: attempt.target,
              evidence: null,
            });
          },
          opState: () => Effect.die("unused"),
          cancel: () => Effect.void,
        };

        const result = yield* nativeStep<{ previewOnly: boolean }>(
          fleet,
          { key: DOC_KEY, act: null },
          "ducts.apply.plan",
          { fittings: [] },
          "req-d011-read",
        );
        expect(result).toEqual({ previewOnly: true, writes: [] });
        expect(dispatched).toEqual([
          {
            key: "ducts.apply.plan",
            sessionId: "revit-d011",
            target: DOC_ACT,
          },
        ]);
      }),
  );

  effectTest("preserves target: null for session-only dispatches when target.key is absent", () =>
    Effect.gen(function* () {
      let seenTarget: DocumentActTarget | null | undefined;
      const fleet: CommandFleet = {
        roster: Effect.succeed(makeRoster()),
        dispatch: (attempt) => {
          seenTarget = attempt.target;
          return Effect.succeed({
            outcome: { kind: "succeeded", result: { ok: true } },
            ranOn: null,
            evidence: null,
          });
        },
        opState: () => Effect.die("unused"),
        cancel: () => Effect.void,
      };

      yield* nativeStep(fleet, { session: "revit-d011", act: null }, "host.ops.catalog", {});
      expect(seenTarget).toBeNull();
    }),
  );

  effectTest("still refuses a stale open fence when target.act is supplied", () =>
    Effect.gen(function* () {
      let dispatchCount = 0;
      const fleet: CommandFleet = {
        roster: Effect.succeed(makeRoster()),
        dispatch: () => {
          dispatchCount += 1;
          return Effect.succeed({
            outcome: { kind: "succeeded", result: {} },
            ranOn: null,
            evidence: null,
          });
        },
        opState: () => Effect.die("unused"),
        cancel: () => Effect.void,
      };

      const outcome = yield* Effect.result(
        nativeStep(
          fleet,
          {
            key: DOC_KEY,
            act: {
              key: DOC_KEY,
              fence: { incarnationId: "inc-d011", openId: "open-old", keyEpoch: 3 },
            },
          },
          "ducts.apply",
          {},
        ),
      );
      expect(outcome._tag).toBe("Failure");
      expect(dispatchCount).toBe(0);
      if (outcome._tag === "Failure") {
        expect(outcome.failure).toBeInstanceOf(StepFailure);
        expect(outcome.failure.status).toBe(409);
      }
    }),
  );
});
