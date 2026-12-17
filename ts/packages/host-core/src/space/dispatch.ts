/**
 * The one Space dispatch (model-knowledge J4): every Space question from Pea, a Pod, the web or
 * `/call` answers here, through the engine over retained evidence.
 *
 * - A dated ask (exact `observationId` or `basis`, or any ask under a History point) is `querySpace`
 *   alone: zero native calls, whether Revit is open or not.
 * - A live ask names only its document. With that document open, the host binds its exact opening
 *   and revision, and asks the engine over each retained capture at that basis, newest first. Only
 *   when the engine proves the evidence is missing (`missing-observation`, `outside-reach`) does the
 *   host acquire the question's declared extent through `revit.detail.space-scene`, once, and ask
 *   again. Covered evidence is never re-acquired. With the document closed, a live ask selects
 *   nothing (a document alone is no selector) and `querySpace` refuses it.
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
import { FactClock } from "../reads/fact-clock.ts";
import { FeedDepsNoopLayer } from "../reads/index.ts";
import { NO_INPUTS } from "../selection/schema.ts";
import { CheckpointHistory, RevitFleet, RevitRead, type FleetDocument } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { SpaceObservations } from "./observations.ts";
import {
  ingestSpaceStaging,
  querySpace,
  SPACE_QUERY_READ,
  spaceQuestionKey,
  type SpaceQueryInput,
} from "./replay.ts";

type Box = readonly [number, number, number, number, number, number];
const finite = (values: unknown, length: number): values is number[] =>
  Array.isArray(values) && values.length === length && values.every(Number.isFinite);
const boxOf = (points: ReadonlyArray<readonly number[]>, pad: number): Box => {
  const axis = (i: number, pick: (...v: number[]) => number, sign: number) =>
    pick(...points.map((p) => p[i]!)) + sign * pad;
  return [
    axis(0, Math.min, -1),
    axis(1, Math.min, -1),
    axis(2, Math.min, -1),
    axis(0, Math.max, 1),
    axis(1, Math.max, 1),
    axis(2, Math.max, 1),
  ];
};

/**
 * The extent a live question declares, to plan one acquisition. Exception to "Pe.Space validates its
 * payloads" (r-ctr-scene-request-handrolled): this reads only the declared box, points and profile
 * to choose what Revit captures; it never validates, and the engine alone decides whether that
 * capture covers the question. A question whose extent needs Revit to resolve (a room region, a
 * scene focus) plans nothing and keeps its gap.
 */
const declaredExtent = (question: SpaceQueryInput["question"]): Box | null => {
  const payload = question[question.kind] as Record<string, unknown> | undefined;
  if (!payload) return null;
  const box = (value: unknown) => (finite(value, 6) ? (value as unknown as Box) : null);
  switch (question.kind) {
    case "route":
      return box(payload.corridor);
    case "census":
    case "corridor":
      return box(payload.box);
    case "slice": {
      const region = payload.region as { box?: unknown } | undefined;
      return box(region?.box);
    }
    case "containment":
      return finite(payload.point, 3) ? boxOf([payload.point], 0.5) : null;
    case "probe": {
      const reach = typeof payload.maxDistanceFt === "number" ? payload.maxDistanceFt : 200;
      if (!finite(payload.at, 3)) return null;
      const [x, y, z] = payload.at;
      return [x! - 0.5, y! - 0.5, z! - reach, x! + 0.5, y! + 0.5, z! + reach];
    }
    case "clearance":
    case "sweep": {
      const { polyline, widthFt, heightFt, clearanceFt } = payload;
      if (!Array.isArray(polyline) || !polyline.every((p) => finite(p, 3))) return null;
      if (![widthFt, heightFt, clearanceFt].every((n) => typeof n === "number")) return null;
      const pad = Math.hypot(widthFt as number, heightFt as number) / 2 + (clearanceFt as number);
      return boxOf(polyline as number[][], pad);
    }
    default:
      return null;
  }
};

/** Engine gaps that prove the evidence is absent, as opposed to present and not good enough. */
const ACQUIRABLE = new Set(["missing-observation", "outside-reach"]);

const basisOf = (open: FleetDocument): DocumentBasisRef => ({
  key: open.act.key,
  source: open.source,
  fence: open.act.fence,
  revision: open.changeRevision,
});

/** Capture `extent` in the open document; the staging receipt becomes a retained observation. */
const acquire = Effect.fn("Space.acquire")(function* (open: FleetDocument, extent: Box) {
  const [minX, minY, minZ, maxX, maxY, maxZ] = extent;
  const answer = yield* (yield* RevitRead)
    .native("revit.detail.space-scene", {
      via: null,
      request: {
        bounds: { minX, minY, minZ, maxX, maxY, maxZ },
        contextRepresentation: "meshes",
      } as never,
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
  const ask = Effect.fn("Space.askAtBasis")(function* () {
    const captures = yield* (yield* SpaceObservations).getByBasis(basis);
    if (captures.length === 0) return yield* querySpace({ ...input, basis }, null);
    let last: SpaceAnswer | null = null;
    for (const { observationId } of captures) {
      last = yield* querySpace({ ...input, basis, observationId }, null);
      if (last.status === "answered" || !ACQUIRABLE.has(String(last.gap?.kind))) break;
    }
    return last!;
  });
  const first = yield* ask();
  const extent = declaredExtent(input.question);
  if (first.status === "answered" || !ACQUIRABLE.has(String(first.gap?.kind)) || !extent)
    return first;
  yield* acquire(open, extent);
  return yield* ask();
});
