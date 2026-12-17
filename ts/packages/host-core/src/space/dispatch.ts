/**
 * The one Space dispatch (model-knowledge J4): every Space question from Pea, a Pod, the web or
 * `/call` answers here, through the engine over retained evidence.
 *
 * - A dated ask (exact `observationId` or `basis`, or any ask under a History point) is `querySpace`
 *   alone: zero native calls, whether Revit is open or not.
 * - A live ask names only its document. With that document open, the host binds its exact opening
 *   and revision, and asks the engine over each retained capture at that basis, newest first
 *   (`querySpace` by basis; or with zero evidence when that basis has no capture yet). Only on
 *   `outside-reach` does the host
 *   acquire, once, through `revit.detail.space-scene`, then ask again: the engine's `neededBox`
 *   when it names one; else, for a scene question whose focus is all this document's own elements,
 *   exactly those elements by UniqueId with the question's padding and representation (the question
 *   is the capture spec; the host plans no extent). Covered evidence is never re-acquired, and any
 *   other box-less gap (a linked focus, a removed observation) acquires nothing and stays the
 *   answer. Every capture is retained as an observation (its opening, each box it searched, the focus
 *   it could not draw), and only the engine, asked again over it, answers: a capture never answers
 *   its own question. Captures that read other rules (`broader-rules`) plan the capture as if none
 *   existed. With the document closed, a live ask selects nothing (a document alone is no
 *   selector) and `querySpace` refuses it.
 * - Every answer given outside a History point is kept, off the read path, as that document's
 *   saved answer to the question; the next point seals it, and that point returns it unchanged.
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
import {
  ingestSpaceStaging,
  planSpaceWithoutEvidence,
  querySpace,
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
type Representation = z.infer<typeof hostFocusSceneSchema>["contextRepresentation"];
type SceneCapture =
  | { bounds: NeededBox; contextRepresentation: Representation }
  | {
      uniqueIds: string[];
      contextPaddingFt: number;
      contextRepresentation: Representation;
      maxTriangles?: number;
    };
/** The representation a scene question draws its context in; every other question reads meshes. */
const sceneRepresentationSchema = z.looseObject({
  contextRepresentation: hostFocusSceneSchema.shape.contextRepresentation.optional(),
});

/** What an `outside-reach` gap asks the host to capture, or null when it names nothing to capture. */
function captureOf(input: SpaceQueryInput, result: SpaceAnswer, key: string): SceneCapture | null {
  if (result.status !== "gap" || result.gap?.kind !== "outside-reach") return null;
  const box = neededBoxSchema.safeParse(result.gap.neededBox);
  const drawn = sceneRepresentationSchema.safeParse(input.question.scene);
  if (box.success)
    return {
      bounds: box.data,
      contextRepresentation:
        input.question.kind === "scene" && drawn.success
          ? (drawn.data.contextRepresentation ?? "overview")
          : "meshes",
    };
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

const basisOf = (open: FleetDocument): DocumentBasisRef => ({
  key: open.act.key,
  source: open.source,
  fence: open.act.fence,
  revision: open.changeRevision,
});

/** Capture in the open document: its snapshot becomes a retained observation before anything asks. */
const acquire = Effect.fn("Space.acquire")(function* (open: FleetDocument, capture: SceneCapture) {
  const answer = yield* (yield* RevitRead)
    .native("revit.detail.space-scene", {
      via: null,
      request: capture,
      target: { kind: "document", ...open.act, session: open.sessionId },
    })
    .pipe(Effect.provide(FeedDepsNoopLayer));
  yield* ingestSpaceStaging(answer.body as unknown);
});

type SpaceAnswer = Effect.Success<ReturnType<typeof querySpace>>;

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
  // Every capture at this exact opening and revision, newest first, until one answers.
  const ask = () => querySpace({ ...input, basis }, null);
  const first = yield* ask();
  if (first.status === "answered") return first;
  // No capture at this basis, or only captures that read other rules (an overview, a narrower
  // filter): plan the question with zero evidence, so the one capture it needs is its own.
  const missing = first.gap?.kind === "missing-observation";
  const planned =
    missing || first.gap?.kind === "broader-rules"
      ? yield* planSpaceWithoutEvidence(input, basis)
      : first;
  const capture = captureOf(input, planned, open.act.key);
  if (!capture) return missing ? planned : first;
  yield* acquire(open, capture);
  return yield* ask();
});
