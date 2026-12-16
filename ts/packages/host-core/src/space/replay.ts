/**
 * Space captures in and dated answers out (model-knowledge J4).
 *
 * - `ingestSpaceStaging`: a live Space read's private staging receipt becomes an immutable
 *   `SpaceObservations` capture (bytes before references) before any caller sees the answer; the
 *   receipt is stripped and the authority observation ID stamped in its place.
 * - `querySpace`: the host-local `space.query` read. It selects one dated observation (explicit ID,
 *   exact basis, or the newest for a document), verifies every retained byte and replays a new
 *   question through `SpaceRunner`. It never names a Revit session and never falls back to live:
 *   a missing or damaged input is a named gap.
 *
 * Portable: no Node module.
 */
import {
  documentBasisSchema,
  documentKeySchema,
  type DocumentBasisRef,
} from "@pe/host-contracts/agent";
import { Effect, Option } from "effect";
import { z } from "zod";
import { HEAVY_READ_KINDS, bytesCacheCodec, cacheKey } from "../cache/heavy-read-cache.ts";
import {
  SpaceRunner,
  SpaceStagingInbox,
  type SpaceRunnerError,
  type SpaceStagingReceipt,
} from "../contributions.ts";
import { HeavyReadCache, Refused } from "../services.ts";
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
  region: z.looseObject({ sources: z.array(snapshotSourceSchema).min(1) }),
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
  const sources = snapshot.region.sources.map((s) => ({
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
    inputSchema: SPACE_SNAPSHOT_INPUT_SCHEMA,
    ruleVersion: snapshot.ruleVersion,
    observedAt: new Date(snapshot.observedAt).toISOString(),
    host,
    sources,
    regions: [snapshot.region],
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

/** The disposable cache key of a PSC1 picture with no retained capture, by its own digest. */
export const spaceSceneCacheKey = (sha256: string) =>
  cacheKey(HEAVY_READ_KINDS.spaceScene, "scene", sha256);

/**
 * Ingest a native Space answer's staging receipt (if any) and return the public answer: receipt
 * removed, `evidence.observationId` the authority ID (null when Revit captured no searched region).
 * A PSC1 picture without a capture goes only to the disposable cache.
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

  let observationId: string | null = null;
  if (staged.snapshot) {
    const manifest = yield* Effect.try({
      try: () =>
        manifestOfSnapshot(JSON.parse(textDecoder.decode(staged.snapshot!)), receipt.scene),
      catch: (error) => refused("native.staging", 502, `Space snapshot: ${String(error)}`),
    });
    const published = yield* (yield* SpaceObservations).publish(
      { manifest, chunks: staged.chunks, scene: staged.scene },
      // A live capture is evidence of its own opening; "current" needs a synchronous roster check.
      { standing: "dated" },
    );
    observationId = published.record.observationId;
  } else if (staged.scene && receipt.scene) {
    yield* (yield* HeavyReadCache).put(
      spaceSceneCacheKey(receipt.scene.sha256),
      bytesCacheCodec,
      staged.scene,
    );
  }
  const { staging: _, ...rest } = evidence;
  return { ...(value as object), evidence: { ...rest, observationId } };
});

/* ── space.query ─────────────────────────────────────────────────────────────────────────── */

type SpaceQuestionKind = "route" | "clearance" | "containment" | "corridor";
export interface SpaceQueryInput {
  readonly documentKey?: string | undefined;
  readonly observationId?: string | undefined;
  readonly basis?: DocumentBasisRef | undefined;
  readonly question: { readonly kind: SpaceQuestionKind } & Record<string, unknown>;
}
export type SpaceQueryGapKind =
  | "missing-observation"
  | "other-document"
  | "other-basis"
  | "missing-chunk"
  | "corrupt-chunk"
  | "corrupt-observation"
  | (string & {});
export interface SpaceQueryGap {
  readonly kind: SpaceQueryGapKind;
  readonly reason: string;
  /** Replay detail as `Pe.Space` names it (chunk digest, placement, subject, region gap). */
  readonly [detail: string]: unknown;
}
export interface SpaceQueryProvenance {
  readonly observationId: string;
  readonly observedAt: string;
  readonly basis: DocumentBasisRef;
  readonly ruleVersion: string | null;
  readonly sources: ReadonlyArray<unknown> | null;
}
export interface SpaceQueryResult {
  readonly status: "answered" | "gap";
  /** Always null: an offline answer never names, waits for or falls back to a Revit session. */
  readonly liveSession: null;
  readonly provenance: SpaceQueryProvenance | null;
  readonly gap: SpaceQueryGap | null;
  readonly answer: unknown;
}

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
  provenance: SpaceQueryProvenance | null,
  gap: SpaceQueryGap,
): SpaceQueryResult => ({ status: "gap", liveSession: null, provenance, gap, answer: null });

const runnerRefusal = (error: SpaceRunnerError) =>
  refused(
    `space.runner-${error.code}`,
    error.code === "unavailable" ? 503 : error.code === "timeout" ? 504 : 502,
    error.stderr ? `${error.message} ${error.stderr.trim()}` : error.message,
  );

/** The fields of a requested basis that differ from an observation's own; key first. */
const basisConflicts = (asked: DocumentBasisRef, own: DocumentBasisRef) =>
  [
    asked.key !== own.key && "key",
    asked.source !== own.source && "source",
    (asked.fence.incarnationId !== own.fence.incarnationId ||
      asked.fence.openId !== own.fence.openId ||
      asked.fence.keyEpoch !== own.fence.keyEpoch) &&
      "fence",
    asked.revision !== own.revision && "revision",
  ].filter((field): field is string => field !== false);

const select = Effect.fn("Space.select")(function* (input: SpaceQueryInput) {
  const observations = yield* SpaceObservations;
  if (
    input.basis !== undefined &&
    input.documentKey !== undefined &&
    input.documentKey !== input.basis.key
  )
    return yield* refused(
      "read.invalid",
      400,
      "documentKey and basis.key name different documents",
    );
  if (input.observationId !== undefined) {
    // Exact: a miss is a gap, never another capture of the same document.
    return yield* observations.getById(input.observationId);
  }
  if (input.basis !== undefined) {
    const [newest] = yield* observations.getByBasis(input.basis);
    return Option.fromUndefinedOr(newest);
  }
  if (input.documentKey === undefined)
    return yield* refused(
      "read.invalid",
      400,
      "space.query needs documentKey, observationId or basis inside its input",
    );
  const document = documentKeySchema.safeParse(input.documentKey);
  if (!document.success)
    return yield* refused("read.invalid", 400, "documentKey is not a document key");
  return yield* observations.getLatestForDocument(document.data);
});

/** `space.query`: one dated observation, verified, replayed. Zero Revit calls by construction. */
export const querySpace = Effect.fn("Space.query")(function* (input: SpaceQueryInput) {
  const found = yield* select(input);
  if (Option.isNone(found))
    return gapResult(null, {
      kind: "missing-observation",
      reason:
        input.observationId !== undefined
          ? `No observation ${input.observationId} is stored; none other is substituted.`
          : "No dated observation of this document matches the selector.",
    });
  const record = found.value;
  if (input.documentKey !== undefined && input.documentKey !== record.document)
    return gapResult(provenanceOf(record, null), {
      kind: "other-document",
      reason: `Observation ${record.observationId} is of another document.`,
    });
  // An exact ID never overrides a basis: every one of its four fields is the observation's own.
  const conflicts = input.basis ? basisConflicts(input.basis, record.host) : [];
  if (conflicts.length > 0)
    return gapResult(provenanceOf(record, null), {
      kind: conflicts[0] === "key" ? "other-document" : "other-basis",
      reason: `Observation ${record.observationId} was taken at another basis (${conflicts.join(", ")}).`,
      fields: conflicts,
    });

  const verified = yield* (yield* SpaceObservations).readVerifiedObservation(record.observationId);
  if (Option.isNone(verified))
    return gapResult(null, { kind: "missing-observation", reason: "The observation was removed." });
  const observation = verified.value;
  if (observation.kind === "gap") {
    const [first] = observation.gaps;
    const kind: SpaceQueryGapKind =
      first?.role === "chunk" ? `${first.reason}-chunk` : "corrupt-observation";
    return gapResult(provenanceOf(record, null), {
      kind,
      reason: `Retained ${first?.role ?? "input"} ${first?.sha256 ?? ""} is ${first?.reason ?? "unreadable"}.`,
      chunkSha256: first?.role === "chunk" ? first.sha256 : null,
      gaps: observation.gaps,
    });
  }
  const { manifest } = observation;
  const provenance = provenanceOf(record, manifest);
  if (manifest.inputSchema !== SPACE_SNAPSHOT_INPUT_SCHEMA)
    return gapResult(provenance, {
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
    gap?: SpaceQueryGap | null;
    provenance?: { observationId?: unknown };
    route?: unknown;
    clearance?: unknown;
    containment?: unknown;
    corridor?: unknown;
  };
  if (response.provenance?.observationId !== record.observationId)
    return yield* refused("space.runner-invalid", 502, "Replay answered for another observation");
  if (response.status !== "answered")
    return gapResult(provenance, response.gap ?? { kind: "invalid-snapshot", reason: "No answer" });
  return {
    status: "answered",
    liveSession: null,
    provenance,
    gap: null,
    answer: response[input.question.kind] ?? null,
  } satisfies SpaceQueryResult;
});

/* ── Scene artifact bytes ────────────────────────────────────────────────────────────────── */

const isPsc1 = (bytes: Uint8Array) =>
  bytes.byteLength >= 8 &&
  bytes[0] === 0x50 &&
  bytes[1] === 0x53 &&
  bytes[2] === 0x43 &&
  bytes[3] === 0x31;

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
  return Option.isSome(cached) && isPsc1(cached.value.value)
    ? ({ kind: "verified", bytes: cached.value.value } as const)
    : ({ kind: "missing" } as const);
});
