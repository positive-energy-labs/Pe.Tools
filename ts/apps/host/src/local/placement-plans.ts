import {
  documentBasisSchema,
  placementBuildInputSchema,
  sameOpenFence,
  sameGeneration,
  type BuildReceipt,
  type DocumentMark,
  type StagedPlan,
} from "@pe/host-contracts/agent";
import type { PlacementBuild } from "@pe/host-contracts/generated";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import {
  BuildReceipts,
  Work,
  defineCommand,
  valueHashOf,
  sealedMarkProbe,
  SpaceObservations,
  type StepRunner,
} from "@pe/host-core";
import { DesignAlternatives } from "@pe/host-core/history";
import {
  openProductDocument,
  productDecode,
  productRefusal,
  stepResult,
} from "@pe/host-internal/product-command";
import { commands } from "@pe/product-catalog/actions";
import { Effect, Option } from "effect";
import type { z } from "zod";

type Placement = z.infer<typeof placementBuildInputSchema>;
type Verb = "work.stagePlan" | "work.updatePlan" | "work.commitPlan" | "work.discardPlan";
const stale = (reason: string) => productRefusal(reason, "preview.stale");
type Prepared = {
  planId: string;
  sessionId: string;
  mark: DocumentMark;
  payload?: Placement;
  previous?: StagedPlan;
};

export const placementPlans = Effect.gen(function* () {
  const receipts = yield* BuildReceipts;
  const alternatives = yield* DesignAlternatives;
  const observations = yield* SpaceObservations;
  const verb = (key: Verb) =>
    defineCommand<unknown, Prepared>(
      { key },
      {
        bind: (raw, ctx) =>
          Effect.gen(function* () {
            const input = yield* productDecode(commands[key].input, raw);
            const { target, mark, sessionId } = yield* openProductDocument(ctx.target);
            const previous =
              "planId" in input
                ? (yield* Work.inspectPlan(ctx, input.planId, mark, key === "work.updatePlan")).plan
                : undefined;
            if (previous && previous.kind !== input.kind)
              return yield* stale("The plan belongs to another action.");
            if (input.kind !== "placement" && key !== "work.discardPlan")
              return yield* stale("Choose a supported plan kind.");
            if (input.kind !== "placement")
              return {
                prepared: { planId: ctx.admissionId, mark, sessionId, previous },
                target,
                claims: [],
                consumes: sealedMarkProbe(mark),
                previewRef: previous?.planId,
                footprint: [],
              };
            const payload = yield* productDecode(
              placementBuildInputSchema,
              "payload" in input ? input.payload : previous?.payload,
            );
            if (payload.alternative) {
              const { id, revision } = payload.alternative;
              const view = yield* alternatives.get(id, revision);
              if (view.document !== mark.key || view.latest !== revision)
                return yield* stale(
                  "The placement alternative belongs to another document or has been superseded.",
                );
            }
            if (payload.observationId) {
              const evidence = Option.getOrUndefined(
                yield* observations.getById(payload.observationId),
              );
              if (
                !evidence ||
                evidence.origin.kind !== "observed" ||
                evidence.document !== mark.key ||
                !sameOpenFence(evidence.host.fence, mark.fence)
              )
                return yield* stale("Use a live placement observation from this opening.");
            }
            return {
              prepared: { planId: ctx.admissionId, mark, sessionId, payload, previous },
              target,
              claims: [],
              consumes: sealedMarkProbe(mark),
              previewRef: previous?.planId,
              footprint: [{ kind: "document", key: mark.key }],
            };
          }),
        run: ({ planId, mark, sessionId, payload, previous }, step: StepRunner) =>
          Effect.gen(function* () {
            if (!payload) return { result: { discarded: previous?.planId } };
            const {
              alternative,
              observationId,
              level,
              expectedTerminalIds,
              intentJson,
              expectedGeneration,
            } = payload;
            const target = { key: mark.key, fence: mark.fence };
            const pinned = previous?.keepProof;
            const solving = key === "work.stagePlan" && intentJson != null;
            const request: PlacementBuild.Req.Request = {
              action: solving ? "solve" : "convert",
              mode: solving ? "manual" : "automatic",
              level,
              expectedDocumentKey: mark.key,
              expectedTerminalIds: expectedTerminalIds ?? undefined,
              expectedGeneration: pinned?.generation ?? expectedGeneration ?? undefined,
              expectedDraftDigest: pinned?.digest,
              intentJson: solving ? intentJson : undefined,
            };
            const send = (name: string) =>
              step.native({ key: name, body: request, target, sessionId });
            let generation = request.expectedGeneration;
            if (solving) {
              const sent = yield* send("placement.build");
              const native = yield* productDecode(
                nativeResponseSchema("placement.build"),
                yield* stepResult(sent),
                "native.placement",
              );
              const result: BuildReceipt = yield* receipts.record({
                receiptId: crypto.randomUUID(),
                actionReceiptId: planId,
                document: mark.key,
                alternative: alternative ?? null,
                observationId: observationId ?? null,
                request,
                native,
              });
              if (result.state !== "drafted" || !native.generation)
                return yield* stale(native.reason ?? "Revit did not confirm a new draft.");
              generation = native.generation;
            }
            const inspected = yield* send("placement.inspect");
            const proof = yield* productDecode(
              nativeResponseSchema("placement.inspect"),
              yield* stepResult(inspected),
              "native.placement",
            );
            const after = documentBasisSchema.safeParse(
              inspected.outcome.kind === "succeeded" && inspected.outcome.nativeEvidence?.after,
            ).data;
            if (
              !after ||
              after.key !== mark.key ||
              after.source !== mark.source ||
              !sameOpenFence(after.fence, mark.fence) ||
              after.revision < mark.changeRevision ||
              (!solving && after.revision !== mark.changeRevision)
            )
              return yield* stale(
                "Revit did not attest the inspected draft revision. Read the draft again.",
              );
            if (
              proof.documentKey !== mark.key ||
              !proof.members.length ||
              (generation && !sameGeneration(proof.generation, generation)) ||
              (pinned &&
                (proof.members.length !== pinned.members.length ||
                  proof.members.some((m, i) => m.uniqueId !== pinned.members[i]?.uniqueId)))
            )
              return yield* stale(
                "Placeholder members are missing or the generation changed. Inspect the live draft.",
              );
            if (key === "work.stagePlan" || key === "work.updatePlan") {
              const { documentKey: _, ...keepProof } = proof;
              return {
                result: proof,
                stagedPlan: Work.stagePlan(
                  planId,
                  "placement",
                  { ...mark, changeRevision: after.revision },
                  payload,
                  proof.members,
                  keepProof,
                ),
              };
            }
            if (
              !pinned ||
              pinned.digest !== proof.digest ||
              valueHashOf(proof.members) !== valueHashOf(pinned.members)
            )
              return yield* stale(
                "The reviewed placeholder geometry changed. Review the draft again.",
              );
            if (key === "work.discardPlan") {
              const cleared = yield* productDecode(
                nativeResponseSchema("placement.discard"),
                yield* stepResult(yield* send("placement.discard")),
                "native.placement",
              );
              if (
                cleared.digest !== pinned.digest ||
                cleared.generation !== pinned.generation ||
                cleared.documentKey !== mark.key
              )
                return yield* stale("Draft removal could not be verified. Inspect Revit.");
              return { result: { discarded: previous?.planId } };
            }
            const native = yield* productDecode(
              nativeResponseSchema("placement.build"),
              yield* stepResult(yield* send("placement.build")),
              "native.placement",
            );
            const result: BuildReceipt = yield* receipts.record({
              receiptId: crypto.randomUUID(),
              actionReceiptId: planId,
              document: mark.key,
              alternative: alternative ?? null,
              observationId: observationId ?? null,
              request,
              native,
            });
            if (result.state !== "kept")
              return yield* stale(
                native.reason ?? "Keep proof failed. Inspect Revit before retrying.",
              );
            return { result };
          }),
      },
    );
  return {
    "work.stagePlan": verb("work.stagePlan"),
    "work.updatePlan": verb("work.updatePlan"),
    "work.commitPlan": verb("work.commitPlan"),
    "work.discardPlan": verb("work.discardPlan"),
  };
});
