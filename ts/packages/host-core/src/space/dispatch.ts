import { canonicalRouteInput, documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import type { HostSessionScope, OpRequestOf } from "@pe/host-contracts/operation-types";
import { Clock, Effect } from "effect";
import { z } from "zod";
import { FactClock } from "../reads/fact-clock.ts";
import { FeedDepsNoopLayer } from "../reads/index.ts";
import { NO_INPUTS, observedLabel } from "../selection/schema.ts";
import {
  CheckpointHistory,
  Refused,
  RevitFleet,
  RevitRead,
  type FleetDocument,
} from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import {
  activeSet,
  capturesNow,
  guardLiveCapture,
  confirmLiveSources,
  lastCaptured,
  liveModelState,
  type LiveModelState,
} from "./live-state.ts";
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

type CaptureRequest = OpRequestOf<"revit.detail.space-scene">;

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

const acquire = Effect.fn("Space.acquire")(function* (
  state: LiveModelState,
  request: CaptureRequest,
  supersedes: readonly string[],
  pictureRound: number | null,
) {
  const { open } = state;
  const read = yield* RevitRead;
  const guard = guardLiveCapture(yield* RevitFleet, state);
  let resume: string | undefined;
  let previous = Infinity;
  for (let slice = 0; slice < MAX_ACQUISITION_SLICES; slice++) {
    const sliceBudget = pictureRound === 0 && slice === 0 ? FIRST_PICTURE : SHORT_SLICE;
    const yieldOnLimit = slice + 1 < MAX_ACQUISITION_SLICES;
    const answer = yield* read
      .native("revit.detail.space-scene", {
        via: null,
        request: {
          ...request,
          ...sliceBudget,
          yieldOnLimit,
          ...(resume ? { resume } : {}),
        },
        target: { kind: "document", ...open.act, session: open.sessionId },
      })
      .pipe(Effect.provide(FeedDepsNoopLayer));
    const { scene, continuation, progress } = answer.body;
    const work = scene?.work;
    const remaining = scene?.completeness?.deferredCandidates;
    if (pictureRound !== null && work)
      yield* Effect.logInfo(
        `space.picture context=${request.contextRepresentation} slice=${slice + 1} totalMs=${work.cumulativeApiHoldMilliseconds} longestMs=${work.longestApiHoldMilliseconds} broad=${work.broadCandidates} extracted=${work.extractedElements} hits=${work.sessionHits} deferred=${remaining} newChunkBytes=${answer.body.stagedChunkBytes} phasesMs=${JSON.stringify(work.phaseMilliseconds)} bySource=${progress?.map((p) => [p.availability, p.broad, p.visitedThisRead, p.remaining].join("/")).join(",")}`,
      );
    if (continuation != null) {
      if (
        !yieldOnLimit ||
        !/^[0-9a-f]{32}$/.test(continuation) ||
        evidenceOf(answer.body)?.staging ||
        scene?.completeness?.limitReason !== "slice-budget" ||
        remaining == null ||
        remaining <= 0 ||
        remaining >= previous
      )
        return yield* new Refused({
          next: { kind: "internal" },
          problem: "space.continuation",
          status: 502,
          message: "Scene read did not advance.",
        });
      resume = continuation;
      previous = remaining;
      continue;
    }
    const ingested = yield* ingestSpaceStaging(answer.body, supersedes, guard);
    const id = evidenceOf(ingested)?.observationId;
    return typeof id === "string" && id.length > 0 ? id : null;
  }
  return null;
});

type SpaceAnswer = Effect.Success<ReturnType<typeof querySpace>>;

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
      inputs: NO_INPUTS,
    },
    [],
  );
  yield* history.settled;
});

export const answerSpace = Effect.fn("Space.answer")(function* (
  ...args: Parameters<typeof dispatchSpace>
) {
  const started = yield* Clock.currentTimeMillis;
  const result = yield* dispatchSpace(...args);
  const { status, gap } = result;
  yield* Effect.logInfo(
    `space.answer kind=${args[0].question.kind} status=${status} ms=${(yield* Clock.currentTimeMillis) - started}${gap ? ` gap=${gap.kind} reason=${JSON.stringify(gap.reason)}` : ""}`,
  );
  return result;
});

const dispatchSpace = Effect.fn("Space.dispatch")(function* (
  input: SpaceQueryInput,
  point: string | null,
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
  const named =
    point !== null ||
    input.alternative ||
    input.observationId !== undefined ||
    input.observationIds !== undefined ||
    input.basis !== undefined;
  if (!state)
    return named || !key.success
      ? yield* querySpace(input, point)
      : yield* askLastCapture(input, key.data);
  const result: SpaceAnswer = {
    ...(state.kind === "gap"
      ? gapResult(input.question.kind, observedLabel("live", null), null, state.gap)
      : yield* askLive(input, state).pipe(
          Effect.catchIf(
            (e) => e.problem === "space.stale",
            (e) =>
              Effect.succeed(
                gapResult(input.question.kind, observedLabel("live", null), null, {
                  kind: "incompatible-revision",
                  reason: e.message,
                }),
              ),
          ),
        )),
    asOf: "now",
  };
  yield* keep(state.kind === "gap" ? state.document : state.host.key, input, result);
  return result;
});

const askLastCapture = Effect.fn("Space.askLastCapture")(function* (
  input: SpaceQueryInput,
  document: DocumentKey,
) {
  const last = yield* lastCaptured(document);
  if (!last)
    return {
      ...gapResult(input.question.kind, observedLabel("live", null), null, {
        kind: "missing-observation",
        reason: `${document} is not open in Revit and Pe has kept no capture of it on this computer. Open it (openDocument) and ask again: the first ask reads what the question needs.`,
      }),
      asOf: "last-capture",
    } satisfies SpaceAnswer;
  const kept = activeSet(yield* (yield* SpaceObservations).getByBasisId(last.basisId));
  return {
    ...(yield* querySpace(
      { ...input, basis: last.host, observationIds: kept.map((r) => r.observationId) },
      null,
      true,
    )),
    asOf: "last-capture",
  } satisfies SpaceAnswer;
});

const askLive = Effect.fn("Space.askLive")(function* (
  input: SpaceQueryInput,
  state: LiveModelState,
) {
  const { open, host: basis } = state;
  const store = yield* SpaceObservations;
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
    return yield* querySpace({ ...input, basis, observationIds }, null, true);
  });

  let current = yield* ask(true);
  const attempted = new Set<string>();
  let repaired = false;
  for (let round = 0; round < MAX_ACQUISITION_ROUNDS; round++) {
    if (current.status === "answered") return current;
    const corrupt = current.gap?.kind === "corrupt-chunk";
    const replaceable = corrupt
      ? current.provenance?.observationIds.filter((id) => !acquired.has(id))
      : current.gap?.kind === "invalid-snapshot" && !repaired
        ? z.array(z.string()).min(2).safeParse(current.gap.conflictingObservationIds).data
        : undefined;
    const conflict = replaceable?.length ? replaceable : undefined;
    if (conflict && !conflict.every((id) => current.provenance?.observationIds.includes(id)))
      return current;
    const plan = conflict ? yield* planSpaceWithoutEvidence(input, basis) : current;
    const capture = captureRequestFromGap(open, plan.gap);
    if (!capture) return current;
    const key = canonicalRouteInput(capture);
    if (!conflict && attempted.has(key)) return current;
    attempted.add(key);
    if (conflict && !corrupt) repaired = true;
    const id = yield* acquire(
      state,
      capture,
      conflict ?? [],
      input.question.kind === "scene" ? round : null,
    );
    if (id) acquired.add(id);
    else if (corrupt) return current;
    current = yield* ask(false);
    if (id && current.status === "answered") yield* confirmLiveSources(yield* RevitFleet, state);
  }
  return current;
});
