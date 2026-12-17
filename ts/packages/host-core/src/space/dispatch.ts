/**
 * The one Space dispatch (model-knowledge J4): every Space question from Pea, a Pod, the web or
 * `/call` answers here, through the engine over retained evidence.
 *
 * - A dated ask (exact `observationId` or `basis`, or any ask under a History point) is `querySpace`
 *   alone: zero native calls, whether Revit is open or not.
 * - A live ask names only its document. With that document open, the host binds its exact opening
 *   and revision, and asks the engine over each retained capture at that basis, newest first (or
 *   with zero evidence when that basis has no capture yet). Only on `outside-reach` does the host
 *   acquire, once, through `revit.detail.space-scene`, then ask again: the engine's `neededBox`
 *   when it names one; else, for a scene question whose focus is all this document's own elements,
 *   exactly those elements by UniqueId with the question's padding and representation (the question
 *   is the capture spec; the host plans no extent). Covered evidence is never re-acquired, and any
 *   other box-less gap (a linked focus, a removed observation) acquires nothing and stays the
 *   answer. A focus capture that retained no evidence (`Scene.Write` searched no complete region:
 *   overview, context none, a focus drawn by proximity) answers its own question with its own
 *   picture, by digest, and is kept per basis and question so the same ask asks Revit nothing. With the document closed, a live ask selects nothing (a document alone is no selector)
 *   and `querySpace` refuses it.
 * - Every answer given outside a History point is kept, off the read path, as that document's
 *   saved answer to the question; the next point seals it, and that point returns it unchanged.
 *
 * Portable: no Node module.
 */
import {
  canonicalRouteInput,
  type DocumentBasisRef,
  documentKeySchema,
  spaceSceneAnswerSchema,
} from "@pe/host-contracts/agent";
import { Effect, Option } from "effect";
import { z } from "zod";
import { cacheKey, HEAVY_READ_KINDS, jsonCacheCodec } from "../cache/heavy-read-cache.ts";
import { FactClock } from "../reads/fact-clock.ts";
import { FeedDepsNoopLayer } from "../reads/index.ts";
import { NO_INPUTS } from "../selection/schema.ts";
import {
  CheckpointHistory,
  HeavyReadCache,
  Refused,
  RevitFleet,
  RevitRead,
  type FleetDocument,
} from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { SpaceObservations } from "./observations.ts";
import {
  ingestSpaceStaging,
  planSpaceWithoutEvidence,
  querySpace,
  readPsc1Header,
  readSpaceScene,
  SPACE_QUERY_READ,
  spaceQuestionKey,
  type SpaceQueryInput,
} from "./replay.ts";

/**
 * The engine's own acquisition plan: on `outside-reach` (including a zero-evidence ask when the
 * opening has no capture yet) the engine names the reach the question asked
 * (`SpaceReplayGap.NeededBox`), and the host captures exactly that box. The host plans no extent of
 * its own.
 */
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

/**
 * A box-less scene question focused on this document's own elements: the native capture takes the
 * same focus (by UniqueId), padding and representation. A linked focus has no native host capture.
 */
const hostFocusSceneSchema = z.looseObject({
  focus: z
    .array(
      z.looseObject({
        documentKey: z.string(),
        placement: z.looseObject({
          hostDocumentKey: z.string(),
          linkUniqueId: z.null().optional(),
        }),
        subjectUniqueId: z.string().min(1),
      }),
    )
    .min(1),
  contextPaddingFt: z.number(),
  contextRepresentation: z.enum(["overview", "none", "meshes"]),
  maxTriangles: z.number().optional(),
});
type SceneCapture =
  | { bounds: NeededBox; contextRepresentation: "meshes" }
  | {
      uniqueIds: string[];
      contextPaddingFt: number;
      contextRepresentation: "overview" | "none" | "meshes";
      maxTriangles?: number;
    };

/** What an `outside-reach` gap asks the host to capture, or null when it names nothing to capture. */
function captureOf(input: SpaceQueryInput, result: SpaceAnswer, key: string): SceneCapture | null {
  if (result.status !== "gap" || result.gap?.kind !== "outside-reach") return null;
  const box = neededBoxSchema.safeParse(result.gap.neededBox);
  if (box.success) return { bounds: box.data, contextRepresentation: "meshes" };
  const scene = hostFocusSceneSchema.safeParse(input.question.scene);
  if (input.question.kind !== "scene" || !scene.success) return null;
  const { focus, contextPaddingFt, contextRepresentation, maxTriangles } = scene.data;
  if (!focus.every((f) => f.documentKey === key && f.placement.hostDocumentKey === key))
    return null;
  return {
    uniqueIds: [...new Set(focus.map((f) => f.subjectUniqueId))],
    contextPaddingFt,
    contextRepresentation,
    ...(maxTriangles === undefined ? {} : { maxTriangles }),
  };
}

/** Gaps that say one capture lacks the evidence, so an older capture at the basis may still hold it. */
const ABSENT = new Set(["missing-observation", "outside-reach"]);

const basisOf = (open: FleetDocument): DocumentBasisRef => ({
  key: open.act.key,
  source: open.source,
  fence: open.act.fence,
  revision: open.changeRevision,
});

/**
 * Capture in the open document. A searched region's snapshot becomes a retained observation; the
 * picture alone goes to the disposable cache. Returns the public receipt (staging removed).
 */
const acquire = Effect.fn("Space.acquire")(function* (open: FleetDocument, capture: SceneCapture) {
  const answer = yield* (yield* RevitRead)
    .native("revit.detail.space-scene", {
      via: null,
      request: capture,
      target: { kind: "document", ...open.act, session: open.sessionId },
    })
    .pipe(Effect.provide(FeedDepsNoopLayer));
  return yield* ingestSpaceStaging(answer.body as unknown);
});

type SpaceAnswer = Effect.Success<ReturnType<typeof querySpace>>;
type SceneAnswer = z.output<typeof spaceSceneAnswerSchema>;

/** A capture's own answer, kept beside its picture: by opening, revision and question. */
const capturedKey = (basis: DocumentBasisRef, question: SpaceQueryInput["question"]) =>
  cacheKey(
    HEAVY_READ_KINDS.spaceProjection,
    "capture",
    canonicalRouteInput([basis, spaceQuestionKey(question)]),
  );
const capturedCodec = jsonCacheCodec((raw) => spaceSceneAnswerSchema.parse(raw));
const capturedAnswer = (basis: DocumentBasisRef, answer: SceneAnswer): SpaceAnswer => ({
  kind: "scene",
  status: "answered",
  liveSession: null,
  provenance: {
    observationId: null,
    observedAt: String(answer.artifact.evidence.observedAt),
    basis,
    ruleVersion: null,
    sources: null,
  },
  gap: null,
  answer,
  selection: { intent: "live", point: null, laterEvidence: [] },
});

/** The kept answer of this exact question at this basis, while its picture is still readable. */
const recallCapture = Effect.fn("Space.recallCapture")(function* (
  input: SpaceQueryInput,
  basis: DocumentBasisRef,
) {
  if (input.question.kind !== "scene") return null;
  const kept = yield* (yield* HeavyReadCache).get(
    capturedKey(basis, input.question),
    capturedCodec,
  );
  if (Option.isNone(kept)) return null;
  const picture = yield* readSpaceScene(kept.value.value.artifact.id);
  return picture.kind === "verified" ? capturedAnswer(basis, kept.value.value) : null;
});

/**
 * A focus capture that retained no observation answers its own question: its receipt and the
 * omissions its picture names, bound to this opening and revision. Null when it retained one (the
 * engine answers from that evidence instead).
 */
const keepCapture = Effect.fn("Space.keepCapture")(function* (
  input: SpaceQueryInput,
  basis: DocumentBasisRef,
  receipt: unknown,
) {
  const observed = (receipt as { evidence?: { observationId?: unknown } } | null)?.evidence;
  if (observed?.observationId !== null) return null;
  const invalid = (message: string) =>
    new Refused({ problem: "space.capture-invalid", status: 502, message });
  const id = String((receipt as { id?: unknown }).id);
  const picture = yield* readSpaceScene(id);
  const header = picture.kind === "verified" ? readPsc1Header(picture.bytes) : null;
  if (
    !header ||
    header.evidence.documentKey !== basis.key ||
    header.evidence.revision !== basis.revision
  )
    return yield* invalid("The captured picture is unreadable or names another opening");
  const answer = spaceSceneAnswerSchema.safeParse({
    artifact: receipt,
    omissions: (header.evidence as { coverage?: unknown }).coverage,
  });
  if (!answer.success) return yield* invalid(`Captured scene answer: ${answer.error.message}`);
  yield* (yield* HeavyReadCache).put(
    capturedKey(basis, input.question),
    capturedCodec,
    answer.data,
  );
  return capturedAnswer(basis, answer.data);
});

/** Keep an answer as its document's saved answer to the question (the next point seals it). */
const keep = Effect.fn("Space.keep")(function* (input: SpaceQueryInput, result: SpaceAnswer) {
  const document = documentKeySchema.safeParse(result.provenance?.basis.key);
  if (result.status !== "answered" || !document.success) return;
  const argsKey = spaceQuestionKey(input.question);
  yield* (yield* CheckpointHistory).keep(
    document.data,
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
    point === null && live && input.observationId === undefined && input.basis === undefined
      ? (yield* (yield* RevitFleet).roster).documents.find(
          (d) => key.success && d.act.key === key.data,
        )
      : undefined;
  if (!open) return yield* querySpace(input, point);
  const result = yield* askLive(input, open);
  yield* keep(input, result);
  return result;
});

const askLive = Effect.fn("Space.askLive")(function* (input: SpaceQueryInput, open: FleetDocument) {
  const basis = basisOf(open);
  const ask = Effect.fn("Space.askAtBasis")(function* (allowZeroEvidencePlan: boolean) {
    const captures = yield* (yield* SpaceObservations).getByBasis(basis);
    if (captures.length === 0)
      return allowZeroEvidencePlan
        ? yield* planSpaceWithoutEvidence(input, basis)
        : yield* querySpace({ ...input, basis }, null);
    let last: SpaceAnswer | null = null;
    for (const { observationId } of captures) {
      last = yield* querySpace({ ...input, basis, observationId }, null);
      if (last.status === "answered" || !ABSENT.has(String(last.gap?.kind))) break;
    }
    return last!;
  });
  const first = yield* ask(true);
  if (first.status === "answered") return first;
  const recalled = yield* recallCapture(input, basis);
  if (recalled) return recalled;
  const capture = captureOf(input, first, open.act.key);
  if (!capture) return first;
  const receipt = yield* acquire(open, capture);
  const own = "uniqueIds" in capture ? yield* keepCapture(input, basis, receipt) : null;
  return own ?? (yield* ask(false));
});
