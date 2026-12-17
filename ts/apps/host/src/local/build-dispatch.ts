import { placementBuildInputSchema, type DocumentActTarget } from "@pe/host-contracts/agent";
import type { PlacementBuild } from "@pe/host-contracts/generated";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import {
  BuildReceipts,
  compareBuildToRehearsal,
  defineCommand,
  resolveOpenDocument,
  Refused,
  RevitFleet,
  SpaceObservations,
  type BuildRecord,
} from "@pe/host-core";
import { DesignAlternatives } from "@pe/host-core/history";
import { notReality, RehearsalOutcomes, type RehearsalRun } from "@pe/host-core/rehearsal";
import { stepResult } from "@pe/host-internal/product-command";
import { Effect, Option } from "effect";
import { fleetLifetimeEffect } from "../fleet-helpers.ts";
import { localHistory } from "../reads/history-routes.ts";

const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, message, status });

interface Prepared {
  readonly actionReceiptId: string;
  readonly target: DocumentActTarget;
  readonly sessionId: string;
  readonly request: PlacementBuild.Req.Request;
  readonly observationId: BuildRecord["observationId"];
  readonly alternative: BuildRecord["alternative"];
  readonly rehearsal: RehearsalRun | null;
}

/** One journal command for /actions and Pea. Admission already requires live headers and a
 * Writer. The journal owns the native attempt and recording even if its HTTP observer leaves. */
export const dispatchPlacementBuild = Effect.gen(function* () {
  const fleet = yield* RevitFleet;
  const receipts = yield* BuildReceipts;
  const alternatives = yield* DesignAlternatives;
  const rehearsals = yield* RehearsalOutcomes;
  const observations = yield* SpaceObservations;

  return defineCommand<unknown, Prepared>(
    { key: "placement.build.apply" },
    {
      bind: (raw, ctx) =>
        Effect.gen(function* () {
          yield* localHistory(ctx.by.caller).pipe(
            Effect.mapError((e) => refuse(e.problem, e.message, e.status)),
          );
          const digests = new Set<string>();
          const trial = notReality([ctx.admissionId, ctx.target, raw], digests);
          if (trial) return yield* trial;
          const observed = new Map<string, string>();
          for (const digest of digests) {
            const observation = yield* observations.getById(digest);
            if (Option.isNone(observation)) continue;
            if (observation.value.origin.kind === "rehearsal")
              return yield* refuse(
                "rehearsal.not-reality",
                "A rehearsal observation cannot supply live placement evidence.",
              );
            observed.set(digest, observation.value.document);
          }
          const parsed = placementBuildInputSchema.safeParse(raw);
          if (!parsed.success) return yield* refuse("build.input", parsed.error.message, 400);
          if (ctx.target?.kind !== "document")
            return yield* refuse("build.target", "Select one open project document.");
          const opening = yield* resolveOpenDocument(ctx.target);
          const { act, session, process } = yield* fleetLifetimeEffect(
            fleet,
            { ...opening.act, session: opening.sessionId },
            "project",
          );
          const target = { kind: "document" as const, ...act, session: session.sessionId };
          const { alternative, rehearsalRunId, observationId, ...input } = parsed.data;
          if (observationId) {
            const document = observed.get(observationId);
            if (document === undefined)
              return yield* refuse("build.observation-unknown", "Unknown placement observation.");
            if (document !== act.key)
              return yield* refuse(
                "selection.document-mismatch",
                "The placement observation belongs to another document.",
              );
          }
          if (alternative) {
            const revision = yield* alternatives.get(alternative.id, alternative.revision);
            if (revision.document !== act.key)
              return yield* refuse(
                "selection.document-mismatch",
                "The alternative belongs to another document.",
              );
          }
          let rehearsal: RehearsalRun | null = null;
          if (rehearsalRunId) {
            const found = yield* rehearsals.get(rehearsalRunId);
            if (Option.isNone(found))
              return yield* refuse("rehearsal.unknown", "Unknown placement rehearsal.");
            rehearsal = found.value;
            if (rehearsal.document !== act.key)
              return yield* refuse(
                "selection.document-mismatch",
                "The rehearsal belongs to another document.",
              );
            if (
              alternative &&
              (alternative.id !== rehearsal.alternative.id ||
                alternative.revision !== rehearsal.alternative.revision)
            )
              return yield* refuse(
                "rehearsal.not-confirmed",
                "The rehearsal did not confirm this alternative revision.",
              );
            if (rehearsal.state !== "confirmed" || !rehearsal.restoration.confirmed)
              return yield* refuse(
                "rehearsal.not-confirmed",
                "The rehearsal did not confirm restoration.",
              );
          }
          return {
            prepared: {
              actionReceiptId: ctx.admissionId,
              target: act,
              sessionId: session.sessionId,
              request: { ...input, mode: input.mode ?? "manual", expectedDocumentKey: act.key },
              observationId: observationId ?? null,
              alternative: alternative ?? rehearsal?.alternative ?? null,
              rehearsal,
            },
            claims: [],
            consumes: [{ kind: "incarnation", probe: { target, process }, expected: true }],
            footprint: [{ kind: "document", key: act.key }],
            target,
          };
        }),
      run: (prepared, step) =>
        Effect.gen(function* () {
          const { actionReceiptId, sessionId, request, target, alternative, rehearsal } = prepared;
          const result = yield* step
            .native({ key: "placement.build", body: request, sessionId, target })
            .pipe(Effect.flatMap(stepResult));
          const decoded = nativeResponseSchema("placement.build").safeParse(result);
          if (!decoded.success)
            return yield* refuse("native.placement", decoded.error.message, 502);
          const outcome = decoded.data;
          const { documentKey, report: _report, reason, blocker, generation, ...facts } = outcome;
          if (
            documentKey !== target.key ||
            facts.action !== request.action ||
            facts.mode !== request.mode
          )
            return yield* refuse(
              "native.placement",
              "Placement reply does not match the admitted document, action and mode.",
              502,
            );
          const receipt = yield* receipts.record({
            ...facts,
            receiptId: crypto.randomUUID(),
            actionReceiptId,
            document: target.key,
            observationId: prepared.observationId,
            generation: generation ?? null,
            reason: reason ?? null,
            blocker: blocker ?? null,
            alternative,
            rehearsalRunId: rehearsal?.run ?? null,
            rehearsalComparison: rehearsal ? compareBuildToRehearsal(outcome, rehearsal) : null,
          });
          return { result: receipt };
        }),
    },
  );
});
