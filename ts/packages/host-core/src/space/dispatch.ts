/**
 * The one Space dispatch (model-knowledge J4): every Space question from Pea, a Pod, the web or
 * `/call` answers here, through the engine over retained evidence.
 *
 * - A dated or proposed ask (exact observation, basis, History point or alternative revision)
 *   uses only retained evidence, regardless of which documents are open.
 * - A live ask names only its document. With that document open, the host binds its exact opening
 *   and revision, and asks the engine over every retained capture of the newest model state read
 *   there (`basisId`: host plus every linked source as read), or with zero evidence when that basis
 *   has no capture yet. Captures of an older model state are never consulted. When the engine
 *   answers `outside-reach` with `neededBox` and/or `neededFocus`, the host fulfills that exact need
 *   through bounded `revit.detail.space-scene` slices (resuming on `slice-budget` until covered,
 *   cancelled, or terminal no-progress) and asks again. Covered evidence is never re-acquired.
 * - Every live answer is kept as that document's saved answer to the question, and every live gap
 *   withdraws the older one, durably before the answer returns; the next point seals either.
 *
 * Portable: no Node module.
 */
import {
  canonicalRouteInput,
  type DocumentBasisRef,
  documentKeySchema,
} from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { z } from "zod";
import { FactClock } from "../reads/fact-clock.ts";
import { FeedDepsNoopLayer } from "../reads/index.ts";
import { NO_INPUTS } from "../selection/schema.ts";
import { CheckpointHistory, RevitFleet, RevitRead, type FleetDocument } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { SpaceObservations } from "./observations.ts";
import { ingestSpaceStaging } from "./staging.ts";
import {
  planSpaceWithoutEvidence,
  querySpace,
  SPACE_QUERY_READ,
  spaceQuestionKey,
  type SpaceQueryInput,
} from "./replay.ts";

/** Bounded slice caps supplied by host live dispatch (`own-astra-slice-owner`). */
const SLICE_MAX_ELEMENTS = 64;
const SLICE_MAX_MILLISECONDS = 4_000;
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
type NeededBox = z.infer<typeof neededBoxSchema>;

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

type CaptureRequest = {
  readonly bounds?: NeededBox;
  readonly uniqueIds?: ReadonlyArray<string>;
  readonly contextPaddingFt?: number;
  readonly focusOnly?: boolean;
  readonly contextRepresentation: "overview" | "none" | "meshes";
};

/** The exact host basis of an open document, as the roster reports it. */
export const basisOfOpen = (open: FleetDocument): DocumentBasisRef => ({
  key: open.act.key,
  source: open.source,
  fence: open.act.fence,
  revision: open.changeRevision,
});

/** Translate engine `NeededBox` / `NeededFocus` / `NeededDetail` verbatim into a capture request. */
function captureRequestFromGap(
  open: FleetDocument,
  gap: Record<string, unknown> | null | undefined,
): CaptureRequest | null {
  if (!gap || gap.kind !== "outside-reach") return null;
  const parsedBox = neededBoxSchema.safeParse(gap.neededBox);
  const parsedFocus = neededFocusSchema.safeParse(gap.neededFocus);
  const parsedDetail = neededDetailSchema.safeParse(gap.neededDetail);
  const bounds = parsedBox.success ? parsedBox.data : undefined;

  if (parsedFocus.success) {
    const focus = parsedFocus.data;
    const uniqueIds = [
      ...new Set(
        focus.subjects
          .filter(
            (s) => s.placement.linkUniqueId == null && s.placement.hostDocumentKey === open.act.key,
          )
          .map((s) => s.subjectUniqueId),
      ),
    ];
    if (uniqueIds.length > 0) {
      const focusOnly = focus.contextRepresentation === "none" && !bounds;
      return {
        uniqueIds,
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
 * resumable `slice-budget` stops until complete, cancelled, or terminal no-progress.
 */
const acquire = Effect.fn("Space.acquire")(function* (
  open: FleetDocument,
  request: CaptureRequest,
) {
  const read = yield* RevitRead;
  let prevDeferred: number | null = null;
  for (let slice = 0; slice < MAX_ACQUISITION_SLICES; slice++) {
    const answer = yield* read
      .native("revit.detail.space-scene", {
        via: null,
        request: {
          ...request,
          sliceMaxElements: SLICE_MAX_ELEMENTS,
          sliceMaxMilliseconds: SLICE_MAX_MILLISECONDS,
        } as never,
        target: { kind: "document", ...open.act, session: open.sessionId },
      })
      .pipe(Effect.provide(FeedDepsNoopLayer));
    yield* ingestSpaceStaging(answer.body as unknown);

    const parsed = sliceCompletenessSchema.safeParse(answer.body);
    const completeness = parsed.success ? parsed.data.scene?.completeness : null;
    if (completeness?.limitReason !== "slice-budget") break;
    const deferred = completeness.deferredCandidates ?? null;
    if (deferred !== null && prevDeferred !== null && deferred >= prevDeferred) break;
    prevDeferred = deferred;
  }
});

type SpaceAnswer = Effect.Success<ReturnType<typeof querySpace>>;

/**
 * Keep a live answer as its document's saved answer to the question, or withdraw the older one on a
 * gap, and return once that is durable: a restart or a later gap never revives a superseded answer.
 */
const keep = Effect.fn("Space.keep")(function* (
  open: FleetDocument,
  input: SpaceQueryInput,
  result: SpaceAnswer,
) {
  const document = open.act.key;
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
) {
  const key = documentKeySchema.safeParse(input.documentKey);
  const open =
    point === null &&
    live &&
    !input.alternative &&
    input.observationId === undefined &&
    input.basis === undefined
      ? (yield* (yield* RevitFleet).roster).documents.find(
          (d) => key.success && d.act.key === key.data,
        )
      : undefined;
  if (!open) return yield* querySpace(input, point);
  const result = yield* askLive(input, open);
  yield* keep(open, input, result);
  return result;
});

const askLive = Effect.fn("Space.askLive")(function* (input: SpaceQueryInput, open: FleetDocument) {
  const basis = basisOfOpen(open);
  const ask = Effect.fn("Space.askAtBasis")(function* (allowZeroEvidencePlan: boolean) {
    const captured = (yield* (yield* SpaceObservations).getByBasis(basis)).length > 0;
    return !captured && allowZeroEvidencePlan
      ? yield* planSpaceWithoutEvidence(input, basis)
      : yield* querySpace({ ...input, basis }, null);
  });

  let current = yield* ask(true);
  const attempted = new Set<string>();
  for (let round = 0; round < MAX_ACQUISITION_ROUNDS; round++) {
    if (current.status === "answered") return current;
    const capture = captureRequestFromGap(open, current.gap as Record<string, unknown> | null);
    if (!capture) return current;
    const key = canonicalRouteInput(capture);
    if (attempted.has(key)) return current;
    attempted.add(key);
    yield* acquire(open, capture);
    current = yield* ask(false);
  }
  return current;
});
