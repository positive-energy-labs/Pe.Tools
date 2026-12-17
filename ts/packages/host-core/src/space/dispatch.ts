/**
 * The one Space dispatch (model-knowledge J4): every Space question from Pea, a Pod, the web or
 * `/call` answers here, through the engine over retained evidence.
 *
 * - A dated ask (exact `observationId` or `basis`, or any ask under a History point) is `querySpace`
 *   alone: zero native calls, whether Revit is open or not.
 * - A live ask names only its document. With that document open, the host binds its exact opening
 *   and revision, and asks the engine once over every retained capture of the newest model state
 *   read there (`basisId`: host plus every linked source as read), or with zero evidence when that
 *   basis has no capture yet. Captures of an older model state are never consulted, so nothing
 *   falls through to a stale linked model. Only when the engine answers `outside-reach` with a
 *   `neededBox` does the host acquire that exact box through `revit.detail.space-scene`, once, and
 *   ask again over the newest model state, which that capture now names. Covered evidence is never
 *   re-acquired, and a box-less gap (such as a focus-element scene with no bounds, or a removed
 *   observation) acquires nothing and stays the answer. With the document closed, a live ask
 *   selects nothing (a document alone is no selector) and `querySpace` refuses it.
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
 * its own; a gap without a box (a focus-element scene with no bounds, a removed observation)
 * acquires nothing and stays the answer.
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

/** The exact host basis of an open document, as the roster reports it. */
export const basisOfOpen = (open: FleetDocument): DocumentBasisRef => ({
  key: open.act.key,
  source: open.source,
  fence: open.act.fence,
  revision: open.changeRevision,
});

/** Capture `bounds` in the open document; the staging receipt becomes a retained observation. */
const acquire = Effect.fn("Space.acquire")(function* (open: FleetDocument, bounds: NeededBox) {
  const answer = yield* (yield* RevitRead)
    .native("revit.detail.space-scene", {
      via: null,
      request: { bounds, contextRepresentation: "meshes" } as never,
      target: { kind: "document", ...open.act, session: open.sessionId },
    })
    .pipe(Effect.provide(FeedDepsNoopLayer));
  yield* ingestSpaceStaging(answer.body as unknown);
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
    point === null && live && input.observationId === undefined && input.basis === undefined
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
  const first = yield* ask(true);
  const needed =
    first.status === "gap" && first.gap?.kind === "outside-reach"
      ? neededBoxSchema.safeParse(first.gap.neededBox)
      : null;
  if (!needed?.success) return first;
  yield* acquire(open, needed.data);
  return yield* ask(false);
});
