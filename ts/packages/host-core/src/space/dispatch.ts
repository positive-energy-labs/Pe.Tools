/**
 * The one Space dispatch (model-knowledge J4): every Space question from Pea, a Pod, the web or
 * `/call` answers here, through the engine over retained evidence.
 *
 * - A dated or proposed ask (exact observation, basis, History point or alternative revision)
 *   uses only retained evidence, regardless of which documents are open.
 * - A live ask names only its document. With that document open, the host binds its model state
 *   now (`live-state.ts`: its exact opening and revision, and every source Revit reads in it),
 *   and asks the engine over the active captures of exactly that state, or with zero evidence
 *   when none stands for it. A capture taken before this ask stands only while Revit reads the
 *   same sources; one this ask acquired (by its own observation ID) was read now. Captures of
 *   another state are never consulted,
 *   even at an unchanged host revision. When the engine
 *   answers `outside-reach` with `neededBox` and/or `neededFocus`, the host fulfills that exact need
 *   through bounded `revit.detail.space-scene` slices (resuming on `slice-budget` until covered,
 *   cancelled, or terminal no-progress) and asks again. A digest conflict authorizes one new read of
 *   this question, replacing only the conflicting captures at the same model state.
 * - Every live answer is kept as that document's saved answer to the question, and every live gap
 *   withdraws the older one, durably before the answer returns; the next point seals either.
 *
 * Portable: no Node module.
 */
import { canonicalRouteInput, documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import type { HostSessionScope, OpRequestOf } from "@pe/host-contracts/operation-types";
import { Effect } from "effect";
import { z } from "zod";
import { FactClock } from "../reads/fact-clock.ts";
import { FeedDepsNoopLayer } from "../reads/index.ts";
import { NO_INPUTS, observedLabel } from "../selection/schema.ts";
import { CheckpointHistory, RevitFleet, RevitRead, type FleetDocument } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import {
  hasPrivateDirectIfcStaging,
  reconcileStagedDirectIfc,
  sanitizeDiagnostic,
} from "./direct-ifc.ts";
import { activeSet, capturesNow, liveModelState, type LiveModelState } from "./live-state.ts";
import { SpaceObservations } from "./observations.ts";
import { evidenceOf, ingestSpaceStaging } from "./staging.ts";
import {
  gapResult,
  planSpaceWithoutEvidence,
  querySpace,
  SPACE_QUERY_READ,
  spaceQuestionKey,
  type SpaceQueryInput,
} from "./replay.ts";

// Replaying the prefix on every small slice turned a 24.8 s Chadds read into 240.3 s.
// Give the first read of a picture the J6 element budget and one minute of uncached
// context. Native checks limits at context candidates. Cold focus misses count toward
// the element limit, but focus, setup, warm replay and staging are outside the clock.
// Neither limit interrupts focus or bounds the full Revit hold.
const FIRST_PICTURE = { sliceMaxElements: 800, sliceMaxMilliseconds: 60_000 };
const SHORT_SLICE = { sliceMaxElements: 64, sliceMaxMilliseconds: 4_000 };
const MAX_ACQUISITION_SLICES = 32;
const MAX_ACQUISITION_ROUNDS = 4;

const neededBoxSchema = z
  .strictObject({
    minX: z.number(),
    minY: z.number(),
    minZ: z.number(),
    maxX: z.number(),
    maxY: z.number(),
    maxZ: z.number(),
  })
  .refine((b) => b.minX < b.maxX && b.minY < b.maxY && b.minZ < b.maxZ);

const neededDetailSchema = z.enum(["outline", "mesh", "mesh-with-curves"]);

const neededFocusSchema = z.strictObject({
  subjects: z
    .array(
      z.strictObject({
        documentKey: z.string().min(1),
        placement: z.strictObject({
          hostDocumentKey: z.string().min(1),
          linkUniqueId: z.string().min(1).nullish(),
        }),
        subjectUniqueId: z.string().min(1),
      }),
    )
    .min(1),
  contextPaddingFt: z.number().min(0).max(1_000),
  contextRepresentation: z.enum(["overview", "none", "meshes"]),
  detail: neededDetailSchema,
});

const sliceCompletenessSchema = z.looseObject({
  scene: z
    .looseObject({
      completeness: z
        .looseObject({
          limitReason: z.string().nullish(),
          deferredCandidates: z.number().int().nonnegative().nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

type CaptureRequest = OpRequestOf<"revit.detail.space-scene">;

/** Translate engine `NeededBox` / `NeededFocus` / `NeededDetail` verbatim into a capture request. */
function captureRequestFromGap(
  open: FleetDocument,
  gap: Record<string, unknown> | null | undefined,
): CaptureRequest | null {
  if (!gap || (gap.kind !== "outside-reach" && gap.kind !== "broader-rules")) return null;
  const parsedBox = neededBoxSchema.safeParse(gap.neededBox);
  const parsedFocus = neededFocusSchema.safeParse(gap.neededFocus);
  const parsedDetail = neededDetailSchema.safeParse(gap.neededDetail);
  if (parsedDetail.success && parsedDetail.data === "mesh-with-curves") return null;
  const bounds = parsedBox.success ? parsedBox.data : undefined;

  if (parsedFocus.success) {
    const focus = parsedFocus.data;
    const subjects = focus.subjects.filter((s) => s.placement.hostDocumentKey === open.act.key);
    const uniqueIds = [
      ...new Set(
        subjects
          .filter((s) => s.placement.linkUniqueId == null && s.documentKey === open.act.key)
          .map((s) => s.subjectUniqueId),
      ),
    ];
    const linkedFocus = subjects.filter((s) => s.placement.linkUniqueId != null);
    if (uniqueIds.length || linkedFocus.length) {
      const focusOnly = focus.contextRepresentation === "none" && !bounds;
      return {
        ...(uniqueIds.length ? { uniqueIds } : {}),
        ...(linkedFocus.length ? { linkedFocus } : {}),
        contextPaddingFt: focus.contextPaddingFt,
        contextRepresentation: focus.contextRepresentation,
        ...(focusOnly ? { focusOnly: true } : {}),
        ...(bounds ? { bounds } : {}),
      };
    }
  }
  if (bounds) {
    const contextRepresentation =
      parsedDetail.success && parsedDetail.data === "outline" ? "overview" : "meshes";
    return { bounds, contextRepresentation };
  }
  return null;
}

/**
 * Capture `request` in the open document with bounded slice limits, looping continuation on
 * resumable `slice-budget` stops until complete, cancelled, or terminal no-progress. Each
 * continuation slice supersedes the previous intermediate slice of the same capture so partial
 * slices never accumulate or poison the completed observation.
 */
const acquire = Effect.fn("Space.acquire")(function* (
  state: LiveModelState,
  request: CaptureRequest,
  supersedes: readonly string[],
  pictureRound: number | null,
) {
  const { open } = state;
  const read = yield* RevitRead;
  /** The captures this acquisition committed: the only ones it may vouch for as read now. */
  const acquired: string[] = [];
  let prevDeferred: number | null = null;
  let activeSupersedes = supersedes;
  let forceNative = pictureRound === null;
  for (let slice = 0; slice < MAX_ACQUISITION_SLICES; slice++) {
    const sliceBudget = pictureRound === 0 && slice === 0 ? FIRST_PICTURE : SHORT_SLICE;
    const representation = forceNative ? "native" : "prefer-direct";
    let answer = yield* read
      .native("revit.detail.space-scene", {
        via: null,
        request: {
          ...request,
          ...sliceBudget,
          ...(representation === "prefer-direct" ? { representation } : {}),
        },
        target: { kind: "document", ...open.act, session: open.sessionId },
      })
      .pipe(Effect.provide(FeedDepsNoopLayer));
    // The projected scene's work describes replay. Keep the actual native holds here,
    // including any completed slices of a subsequently cancelled picture.
    const work = answer.body.scene?.work;
    if (pictureRound !== null && work)
      yield* Effect.logInfo(
        `space.picture context=${request.contextRepresentation} slice=${slice + 1} totalMs=${work.cumulativeApiHoldMilliseconds} longestMs=${work.longestApiHoldMilliseconds}`,
      );

    let ingestedId: string | null = null;
    if (!forceNative && hasPrivateDirectIfcStaging(answer.body)) {
      const ev = evidenceOf(answer.body);
      const reconciled = yield* reconcileStagedDirectIfc({
        rawStaging: ev?.staging,
        state,
        supersedes: activeSupersedes,
      });
      if (reconciled.kind === "reconciled") {
        yield* Effect.logInfo(
          `space.picture.direct-ifc route=${reconciled.route} observationId=${reconciled.observationId}`,
        );
        ingestedId = reconciled.observationId;
      } else if (reconciled.kind === "stale") {
        yield* Effect.logInfo(`space.picture.ifc-stale reason=${reconciled.reason}`);
        break;
      } else {
        yield* Effect.logInfo(
          `space.picture.ifc-fallback reason=${reconciled.fallbackReason} detail=${reconciled.reasons[0] ?? "none"}`,
        );
        forceNative = true;
        answer = yield* read
          .native("revit.detail.space-scene", {
            via: null,
            request: {
              ...request,
              ...sliceBudget,
              representation: "native",
            },
            target: { kind: "document", ...open.act, session: open.sessionId },
          })
          .pipe(Effect.provide(FeedDepsNoopLayer));
        const nativeWork = answer.body.scene?.work;
        if (pictureRound !== null && nativeWork)
          yield* Effect.logInfo(
            `space.picture context=${request.contextRepresentation} slice=${slice + 1} totalMs=${nativeWork.cumulativeApiHoldMilliseconds} longestMs=${nativeWork.longestApiHoldMilliseconds}`,
          );
        const ingested = yield* ingestSpaceStaging(answer.body as unknown, activeSupersedes);
        ingestedId = (evidenceOf(ingested)?.observationId as string | null) ?? null;
      }
    } else {
      if (representation === "prefer-direct") {
        const discoveryReasons = (
          work as { directIfcFallbackReasons?: ReadonlyArray<string> } | undefined
        )?.directIfcFallbackReasons;
        if (discoveryReasons && discoveryReasons.length > 0) {
          yield* Effect.logInfo(
            `space.picture.ifc-fallback reason=${sanitizeDiagnostic(discoveryReasons.join(","))} detail=native-discovery-fallback`,
          );
        }
      }
      const ingested = yield* ingestSpaceStaging(answer.body as unknown, activeSupersedes);
      ingestedId = (evidenceOf(ingested)?.observationId as string | null) ?? null;
    }

    if (typeof ingestedId === "string" && ingestedId.length > 0) acquired.push(ingestedId);

    const parsed = sliceCompletenessSchema.safeParse(answer.body);
    const completeness = parsed.success ? parsed.data.scene?.completeness : null;
    if (completeness?.limitReason !== "slice-budget") break;
    const deferred = completeness.deferredCandidates ?? null;
    if (deferred !== null && prevDeferred !== null && deferred >= prevDeferred) break;
    prevDeferred = deferred;
    activeSupersedes = typeof ingestedId === "string" && ingestedId.length > 0 ? [ingestedId] : [];
  }
  return acquired;
});

/** True when a scene answer came from an incomplete capture (deferred elements), not projection triangle truncation. */
const sceneAnswerDeferredSchema = z.looseObject({
  artifact: z
    .looseObject({
      scene: z
        .looseObject({
          completeness: z
            .looseObject({
              complete: z.boolean().optional(),
              limitReason: z.string().nullish(),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
  omissions: z.array(z.looseObject({ reason: z.string().optional() })).optional(),
});

function hasCaptureDeferredOmission(result: SpaceAnswer): boolean {
  if (result.status !== "answered" || result.kind !== "scene" || !result.answer) return false;
  const parsed = sceneAnswerDeferredSchema.safeParse(result.answer);
  if (!parsed.success) return false;
  const completeness = parsed.data.artifact?.scene?.completeness;
  if (!completeness || completeness.complete !== false) return false;
  if (completeness.limitReason === "output-budget") return false;
  return (parsed.data.omissions ?? []).some((o) => o.reason === "deferred");
}

type SpaceAnswer = Effect.Success<ReturnType<typeof querySpace>>;

/**
 * Keep a live answer as its document's saved answer to the question, or withdraw the older one on a
 * gap, and return once that is durable: a restart or a later gap never revives a superseded answer.
 */
const keep = Effect.fn("Space.keep")(function* (
  document: DocumentKey,
  input: SpaceQueryInput,
  result: SpaceAnswer,
) {
  const argsKey = spaceQuestionKey(input.question);
  const history = yield* CheckpointHistory;
  if (result.status !== "answered") {
    yield* history.withdraw(document, SPACE_QUERY_READ, argsKey);
    return yield* history.settled;
  }
  yield* history.keep(
    document,
    {
      read: SPACE_QUERY_READ,
      argsKey,
      answer: {
        value: result,
        seq: yield* (yield* FactClock).externalSeq,
        deps: [],
        ranOn: { kind: "live", capturing: false },
        evaluation: sha256Hex(canonicalRouteInput([SPACE_QUERY_READ, argsKey, result])),
      },
      // Its evidence is the observation its provenance names, retained by Space, not Work.
      inputs: NO_INPUTS,
    },
    [],
  );
  yield* history.settled;
});

/**
 * `space.query` for every caller. `point` is the History point this side views (the request's own
 * header, after Compare), or null. Only a live ask (its document alone, open in Revit) is kept as
 * the document's saved answer to the question: a dated ask names other evidence than "now", so it
 * never stands in for the live answer (r-host-keep-key-coarse).
 */
export const answerSpace = Effect.fn("Space.answer")(function* (
  input: SpaceQueryInput,
  point: string | null,
  /** False while a History point is held (Compare included) or for a Page: never acquires. */
  live: boolean,
  scope: HostSessionScope = {},
) {
  const key = documentKeySchema.safeParse(input.documentKey);
  const state =
    point === null &&
    live &&
    key.success &&
    !input.alternative &&
    input.observationId === undefined &&
    input.observationIds === undefined &&
    input.basis === undefined
      ? liveModelState(yield* (yield* RevitFleet).roster, key.data, scope)
      : null;
  if (!state) return yield* querySpace(input, point);
  const result =
    state.kind === "gap"
      ? gapResult(input.question.kind, observedLabel("live", null), null, state.gap)
      : yield* askLive(input, state);
  yield* keep(state.kind === "gap" ? state.document : state.host.key, input, result);
  return result;
});

const askLive = Effect.fn("Space.askLive")(function* (
  input: SpaceQueryInput,
  state: LiveModelState,
) {
  const { open, host: basis } = state;
  const store = yield* SpaceObservations;
  // What this ask acquired was read now, whatever Revit can report of its sources: exactly the
  // observation IDs its own acquisitions returned, never another commit that landed meanwhile.
  const acquired = new Set<string>();
  const ask = Effect.fn("Space.askAtBasis")(function* (allowZeroEvidencePlan: boolean) {
    const fresh = (yield* store.getByBasis(basis)).filter((r) => acquired.has(r.observationId));
    const attested = yield* capturesNow(state);
    const now = activeSet([
      ...attested,
      ...fresh.filter((r) => !attested.some((a) => a.observationId === r.observationId)),
    ]);
    if (now.length === 0)
      return allowZeroEvidencePlan
        ? yield* planSpaceWithoutEvidence(input, basis)
        : gapResult(input.question.kind, observedLabel("live", null), null, {
            kind: "missing-observation",
            reason: `No capture of ${basis.key} stands for its model state now; nothing was acquired for it.`,
          });
    const observationIds = now.map((r) => r.observationId);
    return yield* querySpace({ ...input, basis, observationIds }, null);
  });

  let current = yield* ask(true);
  const attempted = new Set<string>();
  let repaired = false;
  for (let round = 0; round < MAX_ACQUISITION_ROUNDS; round++) {
    const deferredScene = hasCaptureDeferredOmission(current);
    if (current.status === "answered" && !deferredScene) return current;
    // Only the engine can identify a digest conflict. Re-plan the question once from
    // scratch. Never pick a winner by age or retry malformed evidence.
    const conflict =
      current.gap?.kind === "invalid-snapshot" && !repaired
        ? z.array(z.string()).min(2).safeParse(current.gap.conflictingObservationIds).data
        : undefined;
    if (conflict && !conflict.every((id) => current.provenance?.observationIds.includes(id)))
      return current;
    const plan =
      conflict || deferredScene ? yield* planSpaceWithoutEvidence(input, basis) : current;
    const capture = captureRequestFromGap(open, plan.gap);
    if (!capture) return current;
    const key = canonicalRouteInput(capture);
    if (!conflict && attempted.has(key)) return current;
    attempted.add(key);
    if (conflict) repaired = true;
    for (const id of yield* acquire(
      state,
      capture,
      conflict ?? [],
      input.question.kind === "scene" ? round : null,
    ))
      acquired.add(id);
    current = yield* ask(false);
  }
  return current;
});
