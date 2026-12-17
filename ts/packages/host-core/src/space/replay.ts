/**
 * Space captures in and dated answers out (model-knowledge J4).
 *
 * - `ingestSpaceStaging`: a live Space read's private staging receipt becomes an immutable
 *   `SpaceObservations` capture (bytes before references) before any caller sees the answer; the
 *   receipt is stripped and the authority observation ID stamped in its place.
 * - `querySpace`: the host-local `space.query` read. `DesignSelectionResolver` resolves its one dated
 *   observation (exact ID or exact basis; under a History point, that point's evidence) and refuses
 *   or gaps every mismatch first; only then are retained bytes verified and a new question replayed
 *   through `SpaceRunner`. It never names a Revit session and never falls back to live: a missing or
 *   damaged input is a named gap.
 * - Under a History point a question the document asked before the point returns its saved answer,
 *   unchanged (`saved`). Any other question is a new answer over the point's own retained evidence,
 *   labelled `analysis` with the observation and rules it used; only an explicit `analysis` may
 *   reach later compatible evidence, and evidence beyond the point is otherwise a gap.
 *
 * Portable: no Node module.
 */
import {
  canonicalRouteInput,
  type DocumentBasisRef,
  documentBasisSchema,
  documentKeySchema,
  spaceElementKey,
  spaceSceneAnswerSchema,
} from "@pe/host-contracts/agent";
import type { OpRequestOf, OpResponseOf } from "@pe/host-contracts/operation-types";
import { OBSERVED, type SelectionLabel } from "../selection/schema.ts";
import { Effect, Option } from "effect";
import { z } from "zod";
import {
  HEAVY_READ_KINDS,
  bytesCacheCodec,
  cacheKey,
  jsonCacheCodec,
} from "../cache/heavy-read-cache.ts";
import { sha256Hex } from "../sha256.ts";
import {
  SpaceRunner,
  SpaceStagingInbox,
  type SpaceRunnerError,
  type SpaceStagingReceipt,
} from "../contributions.ts";
import { HeavyReadCache, Refused } from "../services.ts";
import {
  basisConflicts,
  DesignSelectionResolver,
  type EvidenceAsk,
  type EvidenceGap,
} from "../selection/resolver.ts";
import {
  SPACE_OBSERVATION_SCHEMA,
  SpaceObservations,
  type SpaceObservationManifest,
  type SpaceObservationRecord,
} from "./observations.ts";

/** The `inputSchema` of a manifest whose `replay` is a C# `SpaceObservationSnapshot` v1. */
export const SPACE_SNAPSHOT_INPUT_SCHEMA = "pe.space-snapshot/1";

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const textDecoder = new TextDecoder();

/* ── Staging receipt → observation ───────────────────────────────────────────────────────── */

const stagedFileSchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteLength: z.int().nonnegative(),
});
const stagingReceiptSchema = z.strictObject({
  token: z.string().regex(/^[0-9a-f]{32}$/),
  snapshot: stagedFileSchema.nullish().transform((v) => v ?? null),
  chunks: z.array(stagedFileSchema),
  scene: stagedFileSchema.nullish().transform((v) => v ?? null),
});

/** C# `SourceObservation` as Newtonsoft writes it (null members omitted). */
const snapshotSourceSchema = z.looseObject({
  placement: z.looseObject({
    hostDocumentKey: documentKeySchema,
    linkUniqueId: z.string().min(1).nullish(),
  }),
  revision: z.looseObject({ basis: documentBasisSchema.nullish() }).nullish(),
  toHost: z.array(z.number()),
  availability: z.enum(["loaded", "unloaded", "unavailable"]),
  openWorksets: z.string().nullish(),
});
const snapshotSchema = z.looseObject({
  observedAt: z.string(),
  ruleVersion: z.string().min(1),
  basis: z.looseObject({ sources: z.array(snapshotSourceSchema).min(1) }),
  searchedRegions: z.array(z.unknown()),
  chunks: z.array(
    z.looseObject({
      sha256: z.string(),
      byteLength: z.int().nonnegative(),
      key: z.looseObject({
        sourceDocumentKey: documentKeySchema,
        uniqueId: z.string(),
        versionGuid: z.string(),
        representation: z.enum(["native-mesh", "native-curves"]),
      }),
    }),
  ),
});

/**
 * The host manifest for one producer snapshot. Every manifest field derives from the snapshot, so
 * the two cannot disagree; `spaceObservationManifestSchema` then checks the bindings again.
 */
export const manifestOfSnapshot = (
  raw: unknown,
  scene: { readonly sha256: string; readonly byteLength: number } | null,
): unknown => {
  const snapshot = snapshotSchema.parse(raw);
  const sources = snapshot.basis.sources.map((s) => ({
    placement: {
      hostDocumentKey: s.placement.hostDocumentKey,
      linkUniqueId: s.placement.linkUniqueId ?? null,
    },
    basis: s.availability === "loaded" ? (s.revision?.basis ?? null) : null,
    availability: s.availability,
    toHost: s.toHost,
    openWorksets: s.openWorksets ?? "",
  }));
  const host = sources.find((s) => s.placement.linkUniqueId === null)?.basis ?? null;
  return {
    schema: SPACE_OBSERVATION_SCHEMA,
    // A live capture is observed reality; a rehearsal producer names its own origin.
    origin: OBSERVED,
    inputSchema: SPACE_SNAPSHOT_INPUT_SCHEMA,
    ruleVersion: snapshot.ruleVersion,
    observedAt: new Date(snapshot.observedAt).toISOString(),
    host,
    sources,
    regions: snapshot.searchedRegions,
    chunks: snapshot.chunks.map((c) => ({ sha256: c.sha256, sizeBytes: c.byteLength, ...c.key })),
    scene: scene ? { sha256: scene.sha256, sizeBytes: scene.byteLength } : null,
    replay: raw,
  };
};

const evidenceOf = (value: unknown): Record<string, unknown> | null => {
  if (!value || typeof value !== "object") return null;
  const evidence = (value as { evidence?: unknown }).evidence;
  return evidence && typeof evidence === "object" ? (evidence as Record<string, unknown>) : null;
};

/** The disposable cache key of a projected PSC1 picture, by its own digest. */
export const spaceSceneCacheKey = (sha256: string) =>
  cacheKey(HEAVY_READ_KINDS.spaceScene, "scene", sha256);

/** Cache observation ids are unique per kind. One observation can project many different scenes. */
export const spaceProjectionId = (observationId: string, scene: string) =>
  sha256Hex(JSON.stringify([observationId, scene]));

/** A projection's public answer (receipt and its own omissions), retained beside its bytes. */
export type SpaceProjection = z.output<typeof spaceSceneAnswerSchema>;
const spaceProjectionCodec = jsonCacheCodec((raw) => spaceSceneAnswerSchema.parse(raw));
const projectionKey = (id: string) => cacheKey(HEAVY_READ_KINDS.spaceProjection, "projection", id);

/** The retained public answer of one projection, or none once evicted. */
export const readSpaceProjection = Effect.fn("Space.readProjection")(function* (id: string) {
  return yield* (yield* HeavyReadCache).byId(
    HEAVY_READ_KINDS.spaceProjection,
    id,
    spaceProjectionCodec,
  );
});

/**
 * Ingest a native Space answer's staging receipt (if any) and return the public answer: receipt
 * removed, `evidence.observationId` the authority ID. A native capture always stages its snapshot;
 * a receipt without one is refused, never kept as a picture no observation stands behind.
 */
export const ingestSpaceStaging = Effect.fn("Space.ingestStaging")(function* (value: unknown) {
  const evidence = evidenceOf(value);
  if (!evidence || evidence.staging == null) return value;
  const parsed = stagingReceiptSchema.safeParse(evidence.staging);
  if (!parsed.success)
    return yield* refused("native.staging", 502, `Space staging receipt: ${parsed.error.message}`);
  const receipt: SpaceStagingReceipt = parsed.data;
  const staged = yield* (yield* SpaceStagingInbox)
    .take(receipt)
    .pipe(Effect.mapError((e) => refused("native.staging", 502, e.message)));

  const snapshot = staged.snapshot;
  if (!snapshot) return yield* refused("native.staging", 502, "A Space capture staged no snapshot");
  const manifest = yield* Effect.try({
    try: () => manifestOfSnapshot(JSON.parse(textDecoder.decode(snapshot)), receipt.scene),
    catch: (error) => refused("native.staging", 502, `Space snapshot: ${String(error)}`),
  });
  const published = yield* (yield* SpaceObservations).publish(
    { manifest, chunks: staged.chunks, scene: staged.scene },
    // A live capture is evidence of its own opening; "current" needs a synchronous roster check.
    { standing: "dated" },
  );
  const { staging: _, ...rest } = evidence;
  return {
    ...(value as object),
    evidence: { ...rest, observationId: published.record.observationId },
  };
});

/* ── space.query ─────────────────────────────────────────────────────────────────────────── */

export type SpaceQueryInput = OpRequestOf<"space.query">;
type SpaceQueryResult = OpResponseOf<"space.query">;
type SpaceQueryProvenance = NonNullable<SpaceQueryResult["provenance"]>;
const provenanceOf = (
  record: SpaceObservationRecord,
  manifest: SpaceObservationManifest | null,
): SpaceQueryProvenance => ({
  observationId: record.observationId,
  observedAt: record.observedAt,
  basis: record.host,
  ruleVersion: manifest?.ruleVersion ?? null,
  sources: manifest?.sources ?? null,
});
const gapResult = (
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
    { intent: "live", point: null, laterEvidence: [] },
    null,
    response.gap ?? { kind: "invalid-snapshot", reason: "No gap returned" },
  );
});

/** Gaps that say one capture lacks the evidence (its reach or its rules); another may hold it. */
const ABSENT_EVIDENCE: ReadonlySet<string> = new Set([
  "missing-observation",
  "outside-reach",
  "broader-rules",
]);

/**
 * `space.query`: one resolved dated observation, verified, replayed. Zero Revit calls by
 * construction. `point` is the History point this side views (the request's own header), or null.
 */
export const querySpace = Effect.fn("Space.query")(function* (
  input: SpaceQueryInput,
  point: string | null,
) {
  const kind = input.question.kind;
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
  if (point && document && input.intent !== "analysis") {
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
    const original = Option.map(saved, (pub) => pub.answer.value as SpaceQueryResult);
    // The original answer as it was given, when it answered from the evidence the ask names; only
    // its label says where it now comes from.
    if (
      Option.isSome(original) &&
      (input.observationId === undefined ||
        original.value.provenance?.observationId === input.observationId) &&
      (!basis ||
        (original.value.provenance !== null &&
          basisConflicts(basis, original.value.provenance.basis as typeof basis).length === 0))
    )
      return yield* savedAsGiven(input, original.value, {
        intent: "saved",
        point,
        laterEvidence: [],
      });
  }
  const selection: EvidenceAsk["selection"] = {
    target: point ? { kind: "point", id: point } : { kind: "live", basis: basis ?? null },
    // Without explicit analysis a point reads only its own evidence.
    intent: point ? (input.intent === "analysis" ? "analysis" : "saved") : "live",
    origin: OBSERVED,
  };
  const resolution = yield* selections.evidence({
    document,
    selection,
    observationId: input.observationId,
    basis,
  });
  // Nothing replayed now is a saved answer: at a point it is an analysis, named as one.
  const labelOf = (own: SelectionLabel): SelectionLabel =>
    point ? { ...own, intent: "analysis" } : own;
  if (resolution.kind === "gap")
    return gapResult(
      kind,
      labelOf(resolution.label),
      resolution.record ? provenanceOf(resolution.record, null) : null,
      resolution.gap,
    );
  let result = yield* replayRecord(input, resolution.record, labelOf(resolution.label));
  // The selector's other captures, newest first, each admitted by ID like any exact ask.
  for (const observationId of resolution.alternates) {
    if (result.status === "answered" || !ABSENT_EVIDENCE.has(String(result.gap?.kind))) break;
    const alternate = yield* selections.evidence({ document, selection, observationId, basis });
    if (alternate.kind === "resolved")
      result = yield* replayRecord(input, alternate.record, labelOf(alternate.label));
  }
  return result;
});

/**
 * A saved answer, as it was given. A scene answer's picture must still be readable: bytes evicted
 * from the disposable cache are drawn again from the observation the answer names (zero Revit
 * calls) and must come back byte-identical; otherwise the answer is a `missing-picture` gap, never a
 * digest nothing serves.
 */
const savedAsGiven = Effect.fn("Space.savedAsGiven")(function* (
  input: SpaceQueryInput,
  original: SpaceQueryResult,
  label: SelectionLabel,
) {
  const given = { ...original, selection: label } satisfies SpaceQueryResult;
  if (given.kind !== "scene" || given.status !== "answered" || !given.provenance) return given;
  const digest = (given.answer as SpaceProjection).artifact.id;
  const lost = (reason: string) =>
    gapResult(given.kind, label, given.provenance, { kind: "missing-picture", reason });
  const picture = yield* readSpaceScene(digest);
  if (picture.kind === "verified") return given;
  if (picture.kind === "corrupt") return lost(`Saved picture ${digest} failed its digest.`);
  const record = yield* (yield* SpaceObservations).getById(given.provenance.observationId);
  if (Option.isNone(record))
    return lost(`Saved picture ${digest} was evicted and its observation is gone.`);
  const redrawn = yield* replayRecord(input, record.value, label);
  return redrawn.status === "answered" && (redrawn.answer as SpaceProjection).artifact.id === digest
    ? given
    : lost(`Saved picture ${digest} was evicted and cannot be drawn again from its observation.`);
});

/** One admitted observation, verified, replayed through the engine, and (a scene) published. */
const replayRecord = Effect.fn("Space.replayRecord")(function* (
  input: SpaceQueryInput,
  record: SpaceObservationRecord,
  label: SelectionLabel,
) {
  const kind = input.question.kind;
  const verified = yield* (yield* SpaceObservations).readVerifiedObservation(record.observationId);
  if (Option.isNone(verified))
    return gapResult(kind, label, null, {
      kind: "missing-observation",
      reason: "The observation was removed.",
    });
  const observation = verified.value;
  if (observation.kind === "gap") {
    const [first] = observation.gaps;
    const gap = first?.role === "chunk" ? `${first.reason}-chunk` : "corrupt-observation";
    return gapResult(kind, label, provenanceOf(record, null), {
      kind: gap,
      reason: `Retained ${first?.role ?? "input"} ${first?.sha256 ?? ""} is ${first?.reason ?? "unreadable"}.`,
      chunkSha256: first?.role === "chunk" ? first.sha256 : null,
      gaps: observation.gaps,
    });
  }
  const { manifest } = observation;
  const provenance = provenanceOf(record, manifest);
  if (manifest.inputSchema !== SPACE_SNAPSHOT_INPUT_SCHEMA)
    return gapResult(kind, label, provenance, {
      kind: "corrupt-observation",
      reason: `Observation input schema ${manifest.inputSchema} cannot be replayed here.`,
    });

  const chunks = [...new Map(observation.chunks.map((c) => [c.chunk.sha256, c.bytes]))].map(
    ([sha256, bytes]) => ({ sha256, bytes }),
  );
  const response = (yield* (yield* SpaceRunner)
    .replay({
      request: {
        schemaVersion: 1,
        snapshot: { ...manifest.replay, observationId: record.observationId },
        question: input.question,
        expectedDocumentKey: record.document,
        ...(input.basis
          ? { expectedFence: input.basis.fence, expectedRevision: input.basis.revision }
          : {}),
      },
      chunks,
    })
    .pipe(Effect.mapError(runnerRefusal))) as {
    status?: unknown;
    gap?: EvidenceGap | null;
    provenance?: { observationId?: unknown };
  } & Partial<Record<SpaceQueryInput["question"]["kind"], unknown>>;
  if (response.provenance?.observationId !== record.observationId)
    return yield* refused("space.runner-invalid", 502, "Replay answered for another observation");
  if (response.status !== "answered")
    return gapResult(
      kind,
      label,
      provenance,
      response.gap ?? { kind: "invalid-snapshot", reason: "No answer" },
    );
  const raw = response[kind] ?? null;
  const common = {
    status: "answered",
    liveSession: null,
    provenance,
    gap: null,
    selection: label,
  } as const;
  return kind === "scene"
    ? ({
        ...common,
        kind,
        answer: yield* publishProjection(record, raw),
      } satisfies SpaceQueryResult)
    : ({ ...common, kind, answer: raw } satisfies SpaceQueryResult);
});

/**
 * The one producer of a projected picture (the scene arm of `space.query`). The engine stages PSC1
 * bytes privately; the host takes and verifies them, checks the header names the replayed opening,
 * publishes the bytes under the projection's cache identity, then retains the public answer (receipt
 * and the projection's own omissions) under the same identity: bytes before references. A pin reads
 * both back; nothing else publishes a projection.
 */
const publishProjection = Effect.fn("Space.publishProjection")(function* (
  record: SpaceObservationRecord,
  raw: unknown,
) {
  const invalid = (message: string) => refused("space.runner-invalid", 502, message);
  const answer = z.looseObject({ artifact: z.unknown(), omissions: z.unknown() }).safeParse(raw);
  const evidence = answer.success ? evidenceOf(answer.data.artifact) : null;
  const receipt = stagingReceiptSchema.safeParse(evidence?.staging);
  if (!answer.success || !evidence || !receipt.success || !receipt.data.scene)
    return yield* invalid("A projected scene carries no staged picture");
  const staged = yield* (yield* SpaceStagingInbox)
    .take(receipt.data)
    .pipe(Effect.mapError((e) => invalid(e.message)));
  // A projection draws retained evidence; it never smuggles a new capture in.
  if (!staged.scene || staged.snapshot || staged.chunks.length > 0)
    return yield* invalid("A projection stages exactly one picture");
  const header = readPsc1Header(staged.scene);
  const drawnAt = header && psc1Basis(header);
  if (!drawnAt || basisConflicts(record.host, drawnAt).length > 0)
    return yield* invalid("The projected picture names another opening");
  const sha256 = receipt.data.scene.sha256;
  const { staging: _, ...rest } = evidence;
  const parsed = spaceSceneAnswerSchema.safeParse({
    ...answer.data,
    artifact: {
      ...(answer.data.artifact as object),
      evidence: { ...rest, observationId: record.observationId },
    },
  });
  if (!parsed.success) return yield* invalid(`Projected scene answer: ${parsed.error.message}`);
  if (parsed.data.artifact.id !== sha256)
    return yield* invalid("The projected answer names another picture");
  const cache = yield* HeavyReadCache;
  const stamp = {
    id: spaceProjectionId(record.observationId, sha256),
    capturedAt: record.observedAt,
  };
  yield* cache.put(spaceSceneCacheKey(sha256), bytesCacheCodec, staged.scene, stamp);
  yield* cache.put(projectionKey(stamp.id), spaceProjectionCodec, parsed.data, stamp);
  return parsed.data;
});

/* ── Scene artifact bytes ────────────────────────────────────────────────────────────────── */

export const isPsc1 = (bytes: Uint8Array) =>
  bytes.byteLength >= 8 &&
  new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) === 0x31435350;

/** The part of a PSC1 header (C# `SceneMetadata`) the host binds: its opening and what it draws. */
const psc1HeaderSchema = z.looseObject({
  evidence: z.looseObject({
    documentKey: z.string(),
    sources: z.array(
      z.looseObject({
        placement: z.looseObject({ linkUniqueId: z.string().nullish() }),
        revision: z.looseObject({ basis: documentBasisSchema.nullish() }).nullish(),
      }),
    ),
  }),
  elements: z.array(
    z.looseObject({
      focus: z.boolean(),
      handle: z.looseObject({
        uniqueId: z.string(),
        linkInstanceUniqueId: z.string().nullish(),
      }),
    }),
  ),
});
export type Psc1Header = z.output<typeof psc1HeaderSchema>;

/** The host opening a picture was drawn at (key, source, fence, revision), or null when unnamed. */
export const psc1Basis = (header: Psc1Header): DocumentBasisRef | null =>
  header.evidence.sources.find((s) => !s.placement.linkUniqueId)?.revision?.basis ?? null;

/** The header metadata of PSC1 bytes, or null when they are not a readable picture. */
export const readPsc1Header = (bytes: Uint8Array): Psc1Header | null => {
  if (!isPsc1(bytes)) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset + 4, 4).getUint32(0, true);
  if (8 + length > bytes.byteLength) return null;
  try {
    const parsed = psc1HeaderSchema.safeParse(
      JSON.parse(textDecoder.decode(bytes.subarray(8, 8 + length))),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

/** Whether a picture draws `subject` (a Space element key) as one of its focus elements. */
export const drawsFocus = (header: Psc1Header, subject: string) =>
  header.elements.some((e) => {
    if (!e.focus) return false;
    try {
      return (
        spaceElementKey({
          uniqueId: e.handle.uniqueId,
          hostDocumentKey: header.evidence.documentKey,
          linkInstanceUniqueId: e.handle.linkInstanceUniqueId,
        }) === subject
      );
    } catch {
      return false;
    }
  });

/**
 * One PSC1 picture by digest: the retained capture's verified bytes first, then the disposable
 * cache. A retained byte that fails its digest is `corrupt` (never served, never replaced from
 * the cache); bytes that are not a PSC1 picture are not a scene.
 */
export const readSpaceScene = Effect.fn("Space.readScene")(function* (sha256: string) {
  const retained = yield* (yield* SpaceObservations).readVerifiedBlob(sha256 as never);
  if (retained.kind === "corrupt") return retained;
  if (retained.kind === "verified")
    return isPsc1(retained.bytes) ? retained : ({ kind: "missing" } as const);
  const cached = yield* (yield* HeavyReadCache).get(spaceSceneCacheKey(sha256), bytesCacheCodec);
  return Option.isSome(cached) && cached.value.blob.sha256 === sha256 && isPsc1(cached.value.value)
    ? ({ kind: "verified", bytes: cached.value.value } as const)
    : ({ kind: "missing" } as const);
});
