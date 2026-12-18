import {
  documentKeySchema,
  placementBuildInputSchema,
  placementIntentJsonSchema,
  sameGeneration,
  type BuildReceipt,
  type DocumentActTarget,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import type { PlacementBuild } from "@pe/host-contracts/generated";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import {
  BuildReceipts,
  defineCommand,
  resolveOpenDocument,
  Refused,
  RevitFleet,
  SpaceObservations,
  type BuildAttempt,
  type SpaceObservationRecord,
  type RehearsedRecipe,
} from "@pe/host-core";
import { DesignAlternatives } from "@pe/host-core/history";
import { notReality, RehearsalOutcomes, type RehearsalRun } from "@pe/host-core/rehearsal";
import { stepResult } from "@pe/host-internal/product-command";
import { Effect, Option } from "effect";
import { z } from "zod";
import { fleetLifetimeEffect } from "../fleet-helpers.ts";
import { localHistory } from "../reads/history-routes.ts";

const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, message, status });

type Fence = DocumentActTarget["fence"];
/** One opening of one model: the same Revit process, open and key epoch. */
const sameOpening = (a: Fence, b: Fence) =>
  a.incarnationId === b.incarnationId && a.openId === b.openId && a.keyEpoch === b.keyEpoch;

type Input = Omit<
  z.infer<typeof placementBuildInputSchema>,
  "alternative" | "rehearsalRunId" | "observationId"
>;
type Design = Pick<
  PlacementBuild.Req.Request,
  "level" | "intentJson" | "expectedTerminalIds" | "expectedGeneration"
>;

/** A build without a rehearsal names its own design, and may pin the draft it acts on. */
function ownDesign({
  level,
  intentJson,
  expectedTerminalIds,
  expectedGeneration,
}: Input): Design | string {
  if (!level) return "Name the level to build, or cite the rehearsal whose recipe to build.";
  return {
    level,
    ...(intentJson == null ? {} : { intentJson }),
    ...(expectedTerminalIds == null ? {} : { expectedTerminalIds }),
    ...(expectedGeneration == null ? {} : { expectedGeneration }),
  };
}

/** A build citing a rehearsal builds exactly its recipe: the caller names no design and no draft of
 * its own, and the action must be one the recipe rehearsed. */
function fromRecipe(input: Input, recipe: RehearsedRecipe["placement"]): Design | string {
  const own = (
    ["level", "intentJson", "expectedTerminalIds", "expectedGeneration"] as const
  ).filter((k) => input[k] != null);
  if (own.length)
    return `A build citing a rehearsal builds its recipe; drop ${own.join(", ")} or cite no rehearsal.`;
  const { level, intentJson, convertDraft } = recipe;
  const mode = input.mode ?? "manual";
  const rehearsed =
    input.action === "solve"
      ? intentJson !== null && !convertDraft
      : convertDraft &&
        (intentJson === null || (input.action === "convert" && mode === "automatic"));
  if (!rehearsed)
    return `The rehearsal ran ${intentJson === null ? "no solve" : "a solve"}${convertDraft ? " and a conversion" : ""}; it did not rehearse a ${mode} ${input.action}.`;
  return { level, ...(intentJson === null ? {} : { intentJson }) };
}

/**
 * owner-preland-3: a build citing a rehearsal that converted the current draft acts on exactly the
 * draft Revit recorded on the run, never one the caller names: its generation and its content
 * digest, for every action. Convert binds the live placeholders' content; Keep acts on the increment
 * converted from them, so Revit binds the digest to the placeholder content that increment records
 * it was converted from, and refuses an increment converted from anything else or recording no
 * lineage (preland-astra-01 #2). Revit refuses any other draft (`PlacementDraftRules.Pin`); the host
 * refuses first when it already holds a solve, recorded since the run, that replaced the rehearsed
 * generation.
 */
const rehearsedDraft = (
  receipts: BuildReceipts["Service"],
  document: DocumentKey,
  rehearsal: RehearsalRun,
) =>
  Effect.gen(function* () {
    const draft = rehearsal.placementDraft;
    if (!draft)
      return yield* refuse(
        "rehearsal.draft-unknown",
        "The rehearsal recorded no draft it converted; rehearse the conversion again.",
      );
    const resolved = (yield* receipts.list(document)).find(
      (r): r is Exclude<BuildReceipt, { state: "incident" }> =>
        r.state === "drafted" &&
        r.recordedMs >= rehearsal.recordedMs &&
        !sameGeneration(r.generation, draft.generation),
    );
    if (resolved)
      return yield* refuse(
        "rehearsal.draft-changed",
        `Build ${resolved.receiptId} re-solved the draft to generation ${resolved.generation} after this rehearsal converted ${draft.generation}; rehearse the conversion again.`,
      );
    return { expectedGeneration: draft.generation, expectedDraftDigest: draft.digest };
  });

/** Only the alternative's latest revision may be built: a newer one supersedes what was reviewed. */
const current = (
  alternatives: DesignAlternatives["Service"],
  document: string,
  named: { readonly id: string; readonly revision: number },
) =>
  Effect.gen(function* () {
    const view = yield* alternatives.get(named.id, named.revision);
    if (view.document !== document)
      return yield* refuse(
        "selection.document-mismatch",
        "The alternative belongs to another document.",
      );
    if (view.latest !== named.revision)
      return yield* refuse(
        "alternative.superseded",
        `Alternative revision ${named.revision} is superseded by revision ${view.latest}; review and rehearse the latest.`,
      );
  });

interface Prepared {
  readonly actionReceiptId: string;
  readonly target: DocumentActTarget;
  readonly sessionId: string;
  readonly request: PlacementBuild.Req.Request;
  readonly observationId: BuildAttempt["observationId"];
  readonly alternative: BuildAttempt["alternative"];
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
          const observed = new Map<string, SpaceObservationRecord>();
          for (const digest of digests) {
            const observation = yield* observations.getById(digest);
            if (Option.isNone(observation)) continue;
            if (observation.value.origin.kind === "rehearsal")
              return yield* refuse(
                "rehearsal.not-reality",
                "A rehearsal observation cannot supply live placement evidence.",
              );
            observed.set(digest, observation.value);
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
            const evidence = observed.get(observationId);
            if (evidence === undefined)
              return yield* refuse("build.observation-unknown", "Unknown placement observation.");
            if (evidence.document !== act.key)
              return yield* refuse(
                "selection.document-mismatch",
                "The placement observation belongs to another document.",
              );
            if (!sameOpening(evidence.host.fence, act.fence))
              return yield* refuse(
                "observation.other-opening",
                "The placement observation was read in another opening of this model.",
              );
          }
          if (alternative) yield* current(alternatives, act.key, alternative);
          let rehearsal: RehearsalRun | null = null;
          let recipe: RehearsedRecipe | null = null;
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
            if (!sameOpening(rehearsal.openingFence, act.fence))
              return yield* refuse(
                "rehearsal.other-opening",
                "The rehearsal ran in another opening of this model; rehearse it again here.",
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
            yield* current(alternatives, act.key, rehearsal.alternative);
            recipe = Option.getOrNull(yield* receipts.recipe(rehearsal.run));
            if (!recipe || recipe.recipeSha256 !== rehearsal.recipeSha256)
              return yield* refuse(
                "rehearsal.recipe-unknown",
                "The host does not hold the placement recipe this rehearsal ran.",
              );
          }
          const design = recipe ? fromRecipe(input, recipe.placement) : ownDesign(input);
          if (typeof design === "string")
            return yield* refuse(
              recipe ? "build.rehearsed-design" : "build.input",
              design,
              recipe ? 409 : 400,
            );
          const pin =
            rehearsal && recipe?.placement.intentJson === null && recipe.placement.convertDraft
              ? yield* rehearsedDraft(receipts, act.key, rehearsal)
              : {};
          const request: PlacementBuild.Req.Request = {
            action: input.action,
            mode: input.mode ?? "manual",
            ...design,
            ...pin,
            expectedDocumentKey: act.key,
          };
          const derived = notReality([request]);
          if (derived) return yield* derived;
          return {
            prepared: {
              actionReceiptId: ctx.admissionId,
              target: act,
              sessionId: session.sessionId,
              request,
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
          // An undecodable reply stays an incomplete action: there is no outcome to keep verbatim.
          const decoded = nativeResponseSchema("placement.build").safeParse(result);
          if (!decoded.success)
            return yield* refuse("native.placement", decoded.error.message, 502);
          const receipt = yield* receipts.record({
            receiptId: crypto.randomUUID(),
            actionReceiptId,
            document: target.key,
            observationId: prepared.observationId,
            alternative,
            rehearsalRunId: rehearsal?.run ?? null,
            request,
            native: decoded.data,
          });
          return { result: receipt };
        }),
    },
  );
});

/**
 * Keep the placement recipe a rehearsal ran, for the build that cites it (`fromRecipe`).
 * Departure: the rehearsal dispatch and its run row belong to the rehearsal track, and the row keeps
 * only Revit's digest of the recipe. Build owns this copy, taken at the one door every
 * `rehearsal.run` passes (`call-route.ts`) from the request the host sent and the run it answered.
 * A run whose copy was never kept refuses every build that cites it (`rehearsal.recipe-unknown`).
 */
/** The placement recipe inside a `rehearsal.run` request the rehearsal dispatch already decoded
 * against the catalog; this reads only that member, and no other kind carries one. */
const placementRecipeOf = z.object({
  kind: z.literal("placement-commit"),
  placement: z
    .object({
      level: z.string(),
      intentJson: placementIntentJsonSchema.nullish(),
      convertDraft: z.boolean().nullish(),
    })
    .nullish(),
});

export const rememberRehearsedRecipe = (
  request: unknown,
  answer: { readonly run: string; readonly recipeSha256: string; readonly documentKey: string },
) =>
  Effect.gen(function* () {
    const parsed = placementRecipeOf.safeParse(request);
    if (!parsed.success || !parsed.data.placement) return;
    const { level, intentJson, convertDraft } = parsed.data.placement;
    const document = documentKeySchema.safeParse(answer.documentKey);
    if (!document.success) return;
    yield* (yield* BuildReceipts).rememberRecipe({
      run: answer.run,
      document: document.data,
      recipeSha256: answer.recipeSha256,
      // C# PlacementRehearsalRecipe: ConvertDraft defaults to true.
      placement: { level, intentJson: intentJson ?? null, convertDraft: convertDraft ?? true },
    });
  });
