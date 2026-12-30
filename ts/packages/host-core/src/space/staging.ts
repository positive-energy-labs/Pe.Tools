import { documentKeySchema, type RefusalCode } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { z } from "zod";
import type { Sha256 } from "../ports.ts";
import { SpaceStagingInbox, type SpaceStagingReceipt } from "../contributions.ts";
import { OBSERVED, type SelectionOrigin } from "../selection/schema.ts";
import { HeavyReadCache, Refused } from "../services.ts";
import {
  replaySnapshotSchema,
  SPACE_OBSERVATION_SCHEMA,
  SpaceObservations,
  type SpaceCapture,
} from "./observations.ts";
import { sourceReadingOf } from "./sources.ts";
import { spaceSceneCacheKey } from "./recipes.ts";

const refused = (problem: RefusalCode, status: number, message: string) =>
  new Refused({ next: { kind: "again" }, problem, status, message });
const textDecoder = new TextDecoder();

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

const snapshotSchema = replaySnapshotSchema.safeExtend({
  chunks: z.array(
    replaySnapshotSchema.shape.chunks.element.extend({
      key: z.looseObject({
        sourceDocumentKey: documentKeySchema,
        uniqueId: z.string(),
        versionGuid: z.string(),
        representation: z.enum(["native-mesh", "native-curves"]),
      }),
    }),
  ),
});

export const manifestOfSnapshot = (
  raw: unknown,
  scene: { readonly sha256: string; readonly byteLength: number } | null,
  origin: SelectionOrigin,
): unknown => {
  const snapshot = snapshotSchema.parse(raw);
  const sources = snapshot.basis.sources.map(sourceReadingOf);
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

export const evidenceOf = (value: unknown): Record<string, unknown> | null => {
  if (!value || typeof value !== "object") return null;
  const evidence = (value as { evidence?: unknown }).evidence;
  return evidence && typeof evidence === "object" ? (evidence as Record<string, unknown>) : null;
};

export const publishStagedCapture = Effect.fn("Space.publishStagedCapture")(function* (
  raw: unknown,
  origin: SelectionOrigin,
  supersedes: readonly string[] = [],
  beforeCommit?: SpaceCapture["beforeCommit"],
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
      beforeCommit,
      chunks: staged.chunks,
      scene: staged.scene,
    });
    return published.record.observationId;
  }
  if (staged.scene && scene)
    yield* (yield* HeavyReadCache).putVerified(
      spaceSceneCacheKey(scene.sha256),
      scene.sha256 as Sha256,
      staged.scene,
    );
  return null;
});

export const ingestSpaceStaging = Effect.fn("Space.ingestStaging")(function* (
  value: unknown,
  supersedes: readonly string[] = [],
  beforeCommit?: SpaceCapture["beforeCommit"],
) {
  const evidence = evidenceOf(value);
  if (!evidence || evidence.staging == null) return value;
  const observationId = yield* publishStagedCapture(
    evidence.staging,
    OBSERVED,
    supersedes,
    beforeCommit,
  );
  const { staging: _, ...rest } = evidence;
  return { ...(value as object), evidence: { ...rest, observationId } };
});
