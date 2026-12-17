/**
 * Space captures in (model-knowledge J4, ADR 0075 J9): a native read's private staging receipt
 * becomes an immutable `SpaceObservations` capture (bytes before references) before any caller sees
 * the answer. The producer names the origin: a live read is observed reality, a rehearsal ingest
 * names its run. The receipt is stripped and the authority observation ID stamped in its place.
 *
 * Portable: no Node module.
 */
import { documentBasisSchema, documentKeySchema } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { z } from "zod";
import { bytesCacheCodec } from "../cache/heavy-read-cache.ts";
import { SpaceStagingInbox, type SpaceStagingReceipt } from "../contributions.ts";
import { OBSERVED, type SelectionOrigin } from "../selection/schema.ts";
import { HeavyReadCache, Refused } from "../services.ts";
import { SPACE_OBSERVATION_SCHEMA, SpaceObservations } from "./observations.ts";
import { spaceSceneCacheKey } from "./recipes.ts";

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const textDecoder = new TextDecoder();

/** The `inputSchema` of a manifest whose `replay` is a C# `SpaceObservationSnapshot` v1. */
export const SPACE_SNAPSHOT_INPUT_SCHEMA = "pe.space-snapshot/1";

const stagedFileSchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteLength: z.int().nonnegative(),
});
export const stagingReceiptSchema = z.strictObject({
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
  searchedBoxes: z.array(z.unknown()),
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
 * the two cannot disagree; `spaceObservationManifestSchema` then checks the bindings again. The
 * producer names the origin: a live read says observed, a rehearsal ingest names its run.
 */
export const manifestOfSnapshot = (
  raw: unknown,
  scene: { readonly sha256: string; readonly byteLength: number } | null,
  origin: SelectionOrigin,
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
    origin,
    inputSchema: SPACE_SNAPSHOT_INPUT_SCHEMA,
    ruleVersion: snapshot.ruleVersion,
    observedAt: new Date(snapshot.observedAt).toISOString(),
    host,
    sources,
    chunks: snapshot.chunks.map((c) => ({ sha256: c.sha256, sizeBytes: c.byteLength, ...c.key })),
    scene: scene ? { sha256: scene.sha256, sizeBytes: scene.byteLength } : null,
    replay: raw,
  };
};

/** A native answer's `evidence` object, if it carries one. */
export const evidenceOf = (value: unknown): Record<string, unknown> | null => {
  if (!value || typeof value !== "object") return null;
  const evidence = (value as { evidence?: unknown }).evidence;
  return evidence && typeof evidence === "object" ? (evidence as Record<string, unknown>) : null;
};

/**
 * Take one staging receipt's verified files and publish its capture under `origin` (bytes before
 * references). Null when Revit staged no searched region; a picture without a capture goes only to
 * the disposable cache. The one producer of a staged capture, live or rehearsed.
 *
 * A rehearsal's own picture is taken (its staging folder cleared) but never kept or cached: its
 * PSC1 bytes name the trial's created elements by their bare Revit ids, and the host does not
 * re-encode PSC1/PESG (that would be a second codec beside Pe.Space). Rehearsed pictures are refused
 * by name in `space.query` until native writes trial ids at encode time.
 */
export const publishStagedCapture = Effect.fn("Space.publishStagedCapture")(function* (
  raw: unknown,
  origin: SelectionOrigin,
  /** Captures this one replaces (a fresh live read resolving a digest conflict). */
  supersedes: readonly string[] = [],
) {
  const parsed = stagingReceiptSchema.safeParse(raw);
  if (!parsed.success)
    return yield* refused("native.staging", 502, `Space staging receipt: ${parsed.error.message}`);
  const receipt: SpaceStagingReceipt = parsed.data;
  const taken = yield* (yield* SpaceStagingInbox)
    .take(receipt)
    .pipe(Effect.mapError((e) => refused("native.staging", 502, e.message)));
  const rehearsed = origin.kind === "rehearsal";
  const scene = rehearsed ? null : receipt.scene;
  const staged = rehearsed ? { ...taken, scene: null } : taken;
  if (staged.snapshot) {
    const manifest = yield* Effect.try({
      try: () =>
        manifestOfSnapshot(JSON.parse(textDecoder.decode(staged.snapshot!)), scene, origin),
      catch: (error) => refused("native.staging", 502, `Space snapshot: ${String(error)}`),
    });
    const published = yield* (yield* SpaceObservations).publish({
      manifest,
      supersedes,
      chunks: staged.chunks,
      scene: staged.scene,
    });
    return published.record.observationId;
  }
  if (staged.scene && scene)
    yield* (yield* HeavyReadCache).put(
      spaceSceneCacheKey(scene.sha256),
      bytesCacheCodec,
      staged.scene,
    );
  return null;
});

/**
 * Ingest a native Space answer's staging receipt (if any) and return the public answer: receipt
 * removed, `evidence.observationId` the authority ID (null when Revit captured no searched region).
 * A live read is observed reality.
 */
export const ingestSpaceStaging = Effect.fn("Space.ingestStaging")(function* (
  value: unknown,
  supersedes: readonly string[] = [],
) {
  const evidence = evidenceOf(value);
  if (!evidence || evidence.staging == null) return value;
  const observationId = yield* publishStagedCapture(evidence.staging, OBSERVED, supersedes);
  const { staging: _, ...rest } = evidence;
  return { ...(value as object), evidence: { ...rest, observationId } };
});
