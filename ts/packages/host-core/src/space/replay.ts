/**
 * Dated Space answers out (model-knowledge J4); captures come in through `staging.ts`.
 *
 * - `querySpace`: the host-local `space.query` read. `DesignSelectionResolver` resolves the captures
 *   of one model state (exact ID, a basis's newest, or a point's own), refusing or gapping every
 *   mismatch; then the whole set is verified and replayed once through `SpaceRunner`, which composes
 *   it against its exact sources and applies the chosen revision’s proposals before filtering. A
 *   rehearsal of the revision (`alternative.rehearsal`) reads only that run's captured region.
 * - Under a History point an asked question returns its saved answer unchanged (`saved`, terminal:
 *   that answer or a refusal); any other is an `analysis` over the point's own model state, or a
 *   named later capture of that same state.
 *
 * Portable: no Node module.
 */
import {
  canonicalRouteInput,
  type DocumentBasisRef,
  documentBasisSchema,
  documentKeySchema,
  spaceSceneAnswerSchema,
} from "@pe/host-contracts/agent";
import type { OpRequestOf, OpResponseOf } from "@pe/host-contracts/operation-types";
import { isPsc1, readPsc1Header } from "./psc1.ts";
import type { Proposals } from "../selection/proposals.ts";
import { OBSERVED, observedLabel, type SelectionLabel } from "../selection/schema.ts";
import { Effect, Option } from "effect";
import { z } from "zod";
import type { Sha256 } from "../ports.ts";
import { HEAVY_READ_KINDS } from "../cache/heavy-read-cache.ts";
import { sha256Hex } from "../sha256.ts";
import { SpaceRunner, SpaceStagingInbox, type SpaceRunnerError } from "../contributions.ts";
import { HeavyReadCache, Refused } from "../services.ts";
import {
  basisConflicts,
  DesignSelectionResolver,
  type EvidenceGap,
  type EvidenceSet,
} from "../selection/resolver.ts";
import {
  SpaceObservations,
  spaceObservationManifestSchema,
  type SpaceObservationManifest,
  type VerifiedSpaceObservation,
} from "./observations.ts";
import { rehearsedAnswer } from "../rehearsal/trial.ts";
import { materializePicture, missingPicture, spaceSceneCacheKey, withRecipe } from "./recipes.ts";
import { evidenceOf, SPACE_SNAPSHOT_INPUT_SCHEMA, stagingReceiptSchema } from "./staging.ts";

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const invalid = (message: string) => refused("space.runner-invalid", 502, message);

/* ── space.query ─────────────────────────────────────────────────────────────────────────── */

export type SpaceQueryInput = OpRequestOf<"space.query">;
type SpaceQueryResult = OpResponseOf<"space.query">;
type SpaceQueryProvenance = NonNullable<SpaceQueryResult["provenance"]>;
/** Where an answer came from: its set's newest capture, and every capture the set holds. */
const provenanceOf = (
  records: EvidenceSet,
  manifest: SpaceObservationManifest | null,
): SpaceQueryProvenance => ({
  observationId: records[0].observationId,
  observationIds: records.map((r) => r.observationId).toSorted(),
  observedAt: records[0].observedAt,
  basis: records[0].host,
  ruleVersion: manifest?.ruleVersion ?? null,
  sources: manifest?.sources ?? null,
});
export const gapResult = (
  kind: SpaceQueryInput["question"]["kind"],
  selection: SelectionLabel,
  provenance: SpaceQueryProvenance | null,
  gap: EvidenceGap,
): SpaceQueryResult => ({
  kind,
  status: "gap",
  liveSession: null,
  provenance,
  gap,
  answer: null,
  selection,
});

/** The History read a live Space answer is kept under, and its key: the question alone. */
export const SPACE_QUERY_READ = "space.query";
export const spaceQuestionKey = (question: SpaceQueryInput["question"]) =>
  canonicalRouteInput(question);

const runnerRefusal = (error: SpaceRunnerError) =>
  refused(
    `space.runner-${error.code}`,
    error.code === "unavailable" ? 503 : error.code === "timeout" ? 504 : 502,
    error.stderr ? `${error.message} ${error.stderr.trim()}` : error.message,
  );

/**
 * Ask the spatial engine to plan a question with zero retained evidence (`snapshot: null`).
 * Used only by a live ask when the open document's bound basis has no capture yet: the engine
 * validates the question and returns either `outside-reach` naming `neededBox` (for the host to
 * capture once) or a box-less gap (`outside-reach` without a box, `unsupported-question`).
 * Zero Revit calls; fails closed if the runner ever claims `answered` without an observation.
 */
export const planSpaceWithoutEvidence = Effect.fn("Space.planWithoutEvidence")(function* (
  input: SpaceQueryInput,
  basis: DocumentBasisRef,
) {
  const kind = input.question.kind;
  const response = (yield* (yield* SpaceRunner)
    .replay({
      request: {
        schemaVersion: 1,
        snapshot: null,
        question: input.question,
        expectedDocumentKey: basis.key,
        expectedFence: basis.fence,
        expectedRevision: basis.revision,
      },
      chunks: [],
    })
    .pipe(Effect.mapError(runnerRefusal))) as {
    status?: unknown;
    gap?: EvidenceGap | null;
  };
  if (response.status !== "gap")
    return yield* refused(
      "space.runner-invalid",
      502,
      "Zero-evidence replay cannot answer without an observation",
    );
  return gapResult(
    kind,
    observedLabel("live", null),
    null,
    response.gap ?? { kind: "invalid-snapshot", reason: "No gap returned" },
  );
});

/**
 * `space.query`: one model state's captures, verified, replayed as one set; zero Revit calls by
 * construction. `point` is the History point this side views (the request's own header), or null.
 */
export const querySpace = Effect.fn("Space.query")(function* (
  input: SpaceQueryInput,
  point: string | null,
  scopeScene = false,
) {
  const kind = input.question.kind;
  if (input.alternative && (point !== null || input.basis))
    return yield* refused(
      "read.invalid",
      400,
      "An alternative cannot be combined with a History point or basis.",
    );
  if (input.observationIds && (input.observationId !== undefined || input.alternative))
    return yield* refused(
      "read.invalid",
      400,
      "An exact set cannot also name a capture or alternative.",
    );
  const doc = documentKeySchema.optional().safeParse(input.documentKey);
  const parsedBasis = documentBasisSchema.optional().safeParse(input.basis);
  if (!doc.success || !parsedBasis.success)
    return yield* refused("read.invalid", 400, "Invalid document key or basis");
  const basis = parsedBasis.data;
  if (basis && doc.data && doc.data !== basis.key)
    return yield* refused(
      "read.invalid",
      400,
      "documentKey and basis.key name different documents",
    );
  const selections = yield* DesignSelectionResolver;
  const document = doc.data ?? basis?.key ?? null;
  if (input.intent === "saved" && !point)
    return yield* refused(
      "read.invalid",
      400,
      "intent 'saved' reads a viewed History point; none is viewed",
    );
  if (point && input.intent !== "analysis") {
    // The point names its document when the ask does not; `saved` refuses rather than falling through.
    const saved = yield* selections
      .savedAnswer(
        { document, target: { kind: "point", id: point }, intent: "saved", origin: OBSERVED },
        SPACE_QUERY_READ,
        [spaceQuestionKey(input.question)],
      )
      .pipe(
        Effect.map(Option.some),
        Effect.catchIf(
          (refusal) => refusal.problem === "history.unavailable" && input.intent !== "saved",
          () => Effect.succeedNone,
        ),
      );
    if (Option.isSome(saved)) {
      // The original answer as it was given, when it answered from exactly the evidence the ask
      // names; only its label says where it now comes from.
      const original = saved.value.answer.value as SpaceQueryResult;
      const own = original.provenance;
      const ids = own?.observationIds ?? [];
      if (
        (input.observationId === undefined ||
          (ids.length === 1 && ids[0] === input.observationId)) &&
        (!input.observationIds ||
          canonicalRouteInput(ids) === canonicalRouteInput(input.observationIds.toSorted())) &&
        (!basis || (own !== null && basisConflicts(basis, own.basis as typeof basis).length === 0))
      ) {
        const selection = observedLabel("saved", point);
        // A saved picture stands only while its exact bytes can still be served or re-drawn.
        const gone =
          original.kind === "scene" ? yield* missingPicture(original.answer, redraw) : null;
        if (gone) return gapResult(kind, selection, own, gone);
        return { ...original, selection } satisfies SpaceQueryResult;
      }
      if (input.intent === "saved")
        return yield* refused(
          "history.unavailable",
          409,
          `History point '${point}' saved this question from other evidence than the ask names.`,
        );
    }
  }
  const resolution = yield* selections.evidence({
    document,
    selection: {
      target: input.alternative
        ? { kind: "alternative", ...input.alternative }
        : point
          ? { kind: "point", id: point }
          : { kind: "live", basis: basis ?? null },
      // Without explicit analysis a point reads only its own evidence.
      intent:
        point || input.alternative ? (input.intent === "analysis" ? "analysis" : "saved") : "live",
      origin: OBSERVED,
    },
    observationId: input.observationId,
    observationIds: input.observationIds,
    basis,
  });
  // Nothing replayed now is a saved answer: at a point it is an analysis, named as one.
  const label: SelectionLabel = point
    ? { ...resolution.label, intent: "analysis" }
    : resolution.label;
  if (resolution.kind === "gap")
    return gapResult(
      kind,
      label,
      resolution.record ? provenanceOf([resolution.record], null) : null,
      resolution.gap,
    );
  if (label.origin === "rehearsed") {
    // Rule (ADR 0075): no rehearsal answer hands out a created element under its bare Revit id.
    // Not here: a picture's PSC1/PESG bytes embed those ids, and the host keeps no second codec
    // beside Pe.Space to re-spell them. Native writing trial ids at encode time lifts this refusal;
    // until then every other rehearsed answer re-spells them below.
    if (kind === "scene")
      return yield* refused(
        "rehearsal.scene-unavailable",
        409,
        "Pictures of a rehearsal are not available yet; ask for sections.",
      );
    const result = yield* replaySet(input.question, resolution.records, label, null);
    return yield* rehearsedAnswer(label.alternative.run, result);
  }
  const allowScope =
    scopeScene || (input.observationId === undefined && input.observationIds === undefined);
  const records =
    allowScope && kind === "scene" && resolution.records.length > 1
      ? yield* scopeSceneRecords(input.question, resolution.records, resolution.proposals !== null)
      : resolution.records;
  const result = yield* replaySet(input.question, records, label, resolution.proposals, true);
  // Picture bytes are disposable: what re-draws them is durable before the answer is given.
  return yield* withRecipe(input.question, records, result);
});

type Box = { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
type WireEl = {
  outcome: string;
  hostBox?: Box | null;
  run?: unknown;
  orientedBox?: { frame?: string } | null;
};
type WireReading = { status: string; bounds?: Box | null };
const overlaps = (a: Box, b: Box) =>
  a.minX <= b.maxX &&
  a.maxX >= b.minX &&
  a.minY <= b.maxY &&
  a.maxY >= b.minY &&
  a.minZ <= b.maxZ &&
  a.maxZ >= b.minZ;
const contains = (o: Box, i: Box) =>
  o.minX <= i.minX + 1e-4 &&
  o.maxX >= i.maxX - 1e-4 &&
  o.minY <= i.minY + 1e-4 &&
  o.maxY >= i.maxY - 1e-4 &&
  o.minZ <= i.minZ + 1e-4 &&
  o.maxZ >= i.maxZ - 1e-4;
const expand = (b: Box, p: number): Box => ({
  minX: b.minX - p,
  minY: b.minY - p,
  minZ: b.minZ - p,
  maxX: b.maxX + p,
  maxY: b.maxY + p,
  maxZ: b.maxZ + p,
});
const detailRank = (d: string) => (d === "outline" ? 0 : d === "mesh" ? 1 : 2);
const subjectKey = (p: { hostDocumentKey: string; linkUniqueId?: string | null }, uid: string) =>
  `${p.hostDocumentKey}\0${p.linkUniqueId ?? ""}\0${uid}`;

/** Scope a multi-observation set to only what a `scene` question needs, checking manifests before reading chunks. */
const scopeSceneRecords = Effect.fn("Space.scopeSceneRecords")(function* (
  question: SpaceQueryInput["question"],
  records: EvidenceSet,
  hasProposals: boolean,
): Effect.fn.Return<EvidenceSet, Refused, SpaceObservations> {
  const scene = question.scene as
    | {
        focus?: ReadonlyArray<{
          placement: { hostDocumentKey: string; linkUniqueId?: string | null };
          subjectUniqueId: string;
        }>;
        bounds?: Box | null;
        contextRepresentation?: "overview" | "none" | "meshes";
        contextPaddingFt?: number;
      }
    | undefined;
  const focus = scene?.focus ?? [];
  const bounds = scene?.bounds ?? null;
  if (!bounds && !focus.length) return records;
  const mode = scene?.contextRepresentation ?? "overview";
  const overview = mode === "overview";
  const requiredRank = overview ? 0 : 1;
  const effectivePad = overview
    ? (scene?.contextPaddingFt ?? 15)
    : Math.max(5, scene?.contextPaddingFt ?? 15);
  const focusKeys = new Set(focus.map((f) => subjectKey(f.placement, f.subjectUniqueId)));

  const store = yield* SpaceObservations;
  const decoder = new TextDecoder();
  const entries: Array<{
    record: EvidenceSet[number];
    readings: Map<string, WireReading>;
    elements: Map<string, WireEl>;
    searches: ReadonlyArray<SpaceObservationManifest["replay"]["searches"][number]>;
  }> = [];

  for (const record of records) {
    const blob = yield* store.readVerifiedBlob(record.observationId, record.manifestSizeBytes);
    if (blob.kind !== "verified") return records;
    const parsed = spaceObservationManifestSchema.safeParse(
      yield* Effect.try(() => JSON.parse(decoder.decode(blob.bytes)) as unknown).pipe(
        Effect.orElseSucceed(() => undefined),
      ),
    );
    if (!parsed.success) return records;
    const { focusReadings, sources, searches } = parsed.data.replay;
    const readings = new Map<string, WireReading>();
    for (const r of focusReadings ?? [])
      readings.set(subjectKey(r.subject.placement, r.subject.subjectUniqueId), r);
    const elements = new Map<string, WireEl>();
    for (const s of sources)
      for (const el of s.elements)
        elements.set(subjectKey(s.placement, el.subjectUniqueId), el as WireEl);
    entries.push({
      record,
      readings,
      elements,
      searches: searches.filter((s) => detailRank(s.detail) >= requiredRank),
    });
  }

  const satisfies = (el: WireEl | undefined, r: WireReading | undefined) => {
    if (r?.status === "confirmed-absent") return true;
    const ok =
      !!el &&
      (el.outcome === "acquired" ||
        el.outcome === "empty" ||
        el.outcome === "failed" ||
        el.outcome === "partial");
    if (el)
      return overview
        ? el.run != null || el.orientedBox != null || el.hostBox != null || ok
        : mode === "none"
          ? el.run != null || el.orientedBox?.frame === "symbol" || ok
          : el.run != null || ok;
    return r?.status === "present" && overview && r.bounds != null;
  };
  const isDeferred = (s: (typeof entries)[number]["searches"][number]) =>
    s.omissions.some((o) => o.reason === "deferred");

  if (!hasProposals) {
    for (const entry of entries) {
      let ok = true;
      const needed: Box[] = bounds ? [bounds] : [];
      for (const key of focusKeys) {
        const el = entry.elements.get(key),
          r = entry.readings.get(key);
        if (!satisfies(el, r)) {
          ok = false;
          break;
        }
        if (r?.status !== "confirmed-absent" && mode !== "none" && !bounds) {
          const box = el?.hostBox ?? r?.bounds ?? null;
          if (!box) {
            ok = false;
            break;
          }
          needed.push(expand(box, effectivePad));
        }
      }
      if (!ok) continue;
      if (mode === "none" || needed.length === 0) return [entry.record];
      if (!needed.every((nb) => entry.searches.some((s) => s.boxes.some((sb) => contains(sb, nb)))))
        continue;
      const otherCleaner =
        entry.searches.some(isDeferred) &&
        entries.some(
          (o) =>
            o !== entry &&
            o.searches.some(
              (s) => !isDeferred(s) && s.boxes.some((sb) => needed.some((nb) => overlaps(sb, nb))),
            ),
        );
      if (!otherCleaner) return [entry.record];
    }
  }

  const reachBoxes: Box[] = bounds ? [bounds] : [];
  const chosen = new Set<EvidenceSet[number]>();
  for (const entry of entries) {
    for (const key of focusKeys) {
      const el = entry.elements.get(key),
        r = entry.readings.get(key);
      if (!el && !r) continue;
      chosen.add(entry.record);
      if (!bounds && mode !== "none") {
        const box = el?.hostBox ?? r?.bounds ?? null;
        if (box) reachBoxes.push(expand(box, effectivePad));
      }
    }
  }
  if (mode !== "none" && reachBoxes.length > 0) {
    for (const entry of entries)
      if (
        entry.searches.some((s) => s.boxes.some((sb) => reachBoxes.some((rb) => overlaps(sb, rb))))
      )
        chosen.add(entry.record);
  }
  const [first, ...rest] = records.filter((r) => chosen.has(r));
  return first ? [first, ...rest] : [records[0]];
});

/** A recipe re-drawn over exactly its captures (no selection, no Revit): the digest drawn now. */
export const redraw = Effect.fn("Space.redraw")(function* (
  records: EvidenceSet,
  question: SpaceQueryInput["question"],
  alternative: SelectionLabel["alternative"],
) {
  let label = observedLabel("saved", null);
  let proposals: Proposals | null = null;
  // A rehearsal is never drawn (`space.query` refuses its pictures), so none is re-drawn.
  if (alternative && "run" in alternative) return null;
  if (alternative) {
    const design = yield* (yield* DesignSelectionResolver)
      .proposals(alternative, records[0].document)
      .pipe(Effect.option);
    if (
      Option.isNone(design) ||
      design.value.alternative.proposalsSha256 !== alternative.proposalsSha256
    )
      return null;
    label = {
      intent: "analysis",
      point: design.value.point,
      origin: "proposed",
      alternative,
      laterEvidence: [],
    };
    proposals = design.value.proposals;
  }
  const result = yield* replaySet(question, records, label, proposals);
  return result.kind === "scene" && result.answer ? result.answer.artifact.id : null;
});

/** Every capture verified, then one replay: Pe.Space composes the set against its sources. */
const replaySet = Effect.fn("Space.replaySet")(function* (
  question: SpaceQueryInput["question"],
  records: EvidenceSet,
  label: SelectionLabel,
  proposals: Proposals | null,
  /** Asks name the pictures the cache holds; a re-draw (healing a missing or corrupt one) never. */
  reuseHeld = false,
) {
  const kind = question.kind;
  const store = yield* SpaceObservations;
  const verified: Array<Extract<VerifiedSpaceObservation, { kind: "verified" }>> = [];
  for (const record of records) {
    const found = yield* store.readVerifiedObservation(record.observationId);
    if (Option.isNone(found))
      return gapResult(kind, label, null, {
        kind: "missing-observation",
        reason: `The observation ${record.observationId} was removed.`,
      });
    const observation = found.value;
    if (observation.kind === "gap") {
      const [first] = observation.gaps;
      const gap = first?.role === "chunk" ? `${first.reason}-chunk` : "corrupt-observation";
      return gapResult(kind, label, provenanceOf([record], null), {
        kind: gap,
        reason: `Retained ${first?.role ?? "input"} ${first?.sha256 ?? ""} is ${first?.reason ?? "unreadable"}.`,
        chunkSha256: first?.role === "chunk" ? first.sha256 : null,
        gaps: observation.gaps,
      });
    }
    if (observation.manifest.inputSchema !== SPACE_SNAPSHOT_INPUT_SCHEMA)
      return gapResult(kind, label, provenanceOf([record], observation.manifest), {
        kind: "corrupt-observation",
        reason: `Observation input schema ${observation.manifest.inputSchema} cannot be replayed here.`,
      });
    verified.push(observation);
  }
  const [primary, ...additional] = verified;
  const excluded = proposals ? question.proposalExclusions : undefined;
  const provenance = {
    ...provenanceOf(records, primary!.manifest),
    ...(excluded && { proposalExclusions: excluded }),
  };
  const host = primary!.record.host;
  const snapshotOf = ({ manifest, record }: (typeof verified)[number]) => ({
    ...manifest.replay,
    observationId: record.observationId,
  });
  const chunks = [
    ...new Map(verified.flatMap((o) => o.chunks.map((c) => [c.chunk.sha256, c.bytes] as const))),
  ].map(([sha256, bytes]) => ({ sha256, bytes }));
  const held =
    reuseHeld && kind === "scene"
      ? yield* (yield* HeavyReadCache).held(HEAVY_READ_KINDS.spaceScene)
      : [];
  const response = (yield* (yield* SpaceRunner)
    .replay({
      request: {
        schemaVersion: 1,
        snapshot: snapshotOf(primary!),
        ...(additional.length > 0 ? { additionalSnapshots: additional.map(snapshotOf) } : {}),
        question,
        ...(proposals ? { proposals } : {}),
        expectedDocumentKey: host.key,
        expectedFence: host.fence,
        expectedRevision: host.revision,
        expectedSources: primary!.manifest.replay.basis.sources,
        ...(held.length > 0 ? { heldScenes: held } : {}),
      },
      chunks,
    })
    .pipe(Effect.mapError(runnerRefusal))) as {
    status?: unknown;
    gap?: EvidenceGap | null;
    provenance?: {
      observationId?: unknown;
      proposalsSha256?: unknown;
      proposalExclusions?: unknown;
    };
  } & Partial<Record<SpaceQueryInput["question"]["kind"], unknown>>;
  // Check status before strict composite-ID match so compose gaps return recoverable gaps, never 502.
  const ids = verified.map((o) => o.record.observationId);
  const expectedId = ids.length === 1 ? ids[0] : sha256Hex(ids.join("|"));
  const reportedId = response.provenance?.observationId;
  const answered = response.status === "answered";
  if (reportedId !== expectedId && (answered || reportedId !== ids[0]))
    return yield* refused("space.runner-invalid", 502, "Replay answered for other evidence");
  const askedProposals = label.origin === "proposed" ? label.alternative.proposalsSha256 : null;
  if ((response.provenance?.proposalsSha256 ?? null) !== askedProposals)
    return yield* refused(
      "space.runner-invalid",
      502,
      "Replay answered for other spatial proposals",
    );
  if (
    JSON.stringify(response.provenance?.proposalExclusions ?? null) !==
    JSON.stringify(excluded ?? null)
  )
    return yield* refused("space.runner-invalid", 502, "Replay excluded other spatial proposals");
  if (!answered)
    return gapResult(
      kind,
      label,
      provenance,
      response.gap ?? { kind: "invalid-snapshot", reason: "No answer" },
    );
  const raw = response[kind] ?? null;
  const answer = kind === "scene" ? yield* publishProjection(records, raw, held) : raw;
  return {
    kind,
    status: "answered",
    liveSession: null,
    provenance,
    gap: null,
    selection: label,
    answer,
  } as SpaceQueryResult;
});

/**
 * The one producer of a projected picture (the scene arm of `space.query`). The engine stages PSC1
 * bytes privately; the host takes and verifies them, checks the header names the replayed opening,
 * and caches the bytes by digest before withRecipe publishes the durable receipt and omissions.
 */
const publishProjection = Effect.fn("Space.publishProjection")(function* (
  records: EvidenceSet,
  raw: unknown,
  held: ReadonlyArray<string>,
) {
  const [record] = records;
  const answer = z.looseObject({ artifact: z.unknown(), omissions: z.unknown() }).safeParse(raw);
  const evidence = answer.success ? evidenceOf(answer.data.artifact) : null;
  if (!answer.success || !evidence)
    return yield* invalid("A projected scene carries no staged picture");
  const { staging, ...rest } = evidence;
  const parsed = spaceSceneAnswerSchema.safeParse({
    ...answer.data,
    artifact: {
      ...(answer.data.artifact as object),
      evidence: { ...rest, observationId: record.observationId },
    },
  });
  if (!parsed.success) return yield* invalid(`Projected scene answer: ${parsed.error.message}`);
  const { id, evidence: drawn } = parsed.data.artifact;
  // Unstaged only when Pe.Space hashed what it drew to a digest the cache holds (`held`); each cache
  // read re-verifies those bytes, so they are neither re-read nor re-stored. A re-draw sends no `held`.
  const picture = staging == null && held.includes(id) ? null : yield* takePicture(staging);
  // The answer's evidence is written from the same metadata as the PSC1 header.
  const opening = picture ? picture.opening : drawn;
  if (opening?.documentKey !== record.document || opening?.revision !== record.host.revision)
    return yield* invalid("The projected picture names another opening");
  if (picture && id !== picture.sha256)
    return yield* invalid("The projected answer names another picture");
  if (picture)
    yield* (yield* HeavyReadCache).putVerified(spaceSceneCacheKey(id), id as Sha256, picture.bytes);
  return parsed.data;
});

/** The one staged picture of a projection, verified against its receipt. */
const takePicture = Effect.fn("Space.takePicture")(function* (staging: unknown) {
  const receipt = stagingReceiptSchema.safeParse(staging);
  if (!receipt.success || !receipt.data.scene)
    return yield* invalid("A projected scene carries no staged picture");
  const staged = yield* (yield* SpaceStagingInbox)
    .take(receipt.data)
    .pipe(Effect.mapError((e) => invalid(e.message)));
  // A projection draws retained evidence; it never smuggles a new capture in.
  if (!staged.scene || staged.snapshot || staged.chunks.size > 0)
    return yield* invalid("A projection stages exactly one picture");
  const opening = readPsc1Header(staged.scene)?.evidence;
  return { sha256: receipt.data.scene.sha256, bytes: staged.scene, opening };
});

/* ── Scene artifact bytes ────────────────────────────────────────────────────────────────── */

/**
 * One PSC1 picture by digest: the retained capture's verified bytes first, then the projected
 * picture's one materializer (cached, else re-drawn from its recipe). A retained byte that fails its
 * digest is `corrupt` (never served, never replaced); bytes that are not a PSC1 picture are not a scene.
 */
export const readSpaceScene = Effect.fn("Space.readScene")(function* (sha256: string) {
  const retained = yield* (yield* SpaceObservations).readVerifiedBlob(sha256 as never);
  if (retained.kind === "corrupt") return retained;
  if (retained.kind === "verified")
    return isPsc1(retained.bytes) ? retained : ({ kind: "missing" } as const);
  const drawn = yield* materializePicture(sha256, redraw);
  return Option.isSome(drawn) && isPsc1(drawn.value)
    ? ({ kind: "verified", bytes: drawn.value } as const)
    : ({ kind: "missing" } as const);
});
