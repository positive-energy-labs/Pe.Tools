/**
 * Element version digests as a sync capture retains them (C# `ElementVersionDigest`, schema 2): decode the
 * stored gzip JSON, recompute the observed-inventory `ContentId`, and diff two captures by unique ID.
 * Pure apart from `gunzipSync`; the occurrence store (`sync-handoff.ts`) owns reading the bytes.
 */
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod";

export const PHYSICAL_SCOPE = "physical-v1";
const MAX_EXPANDED_BYTES = 256 * 1024 * 1024;

const boxSchema = z.strictObject({
  minX: z.number(),
  minY: z.number(),
  minZ: z.number(),
  maxX: z.number(),
  maxY: z.number(),
  maxZ: z.number(),
});
const rowSchema = z.strictObject({
  elementId: z.int(),
  uniqueId: z.string().min(1),
  versionGuid: z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  categoryId: z.int().nullish(),
  box: boxSchema.nullish(),
});
export const elementVersionDigestSchema = z.strictObject({
  documentKey: z.string().min(1),
  title: z.string(),
  path: z.string().nullish(),
  documentVersionGuid: z.string(),
  numberOfSaves: z.int(),
  hasUnsavedChanges: z.boolean(),
  rows: z.array(rowSchema),
  scope: z.string().min(1),
  source: z.string().min(1),
  schemaVersion: z.literal(2),
});
export type ElementVersionDigest = z.infer<typeof elementVersionDigestSchema>;
export type ElementVersionRow = ElementVersionDigest["rows"][number];

export function decodeDigest(bytes: Uint8Array): ElementVersionDigest {
  const text = gunzipSync(bytes, { maxOutputLength: MAX_EXPANDED_BYTES }).toString("utf8");
  return elementVersionDigestSchema.parse(JSON.parse(text));
}

const ordinal = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** `floor(x * 1e6 + 0.5)`: the same IEEE operations C# runs, so both sides agree to the bit. */
const micro = (value: number) => Math.floor(value * 1e6 + 0.5).toString();

/**
 * C# `ElementVersionDigests.ContentId`: SHA-256 over the scope and, per row by ordinal unique ID, the
 * unique ID, lowercase version GUID and micro-foot box. Observed inventory only: never a version or parent.
 */
export function contentIdOf(digest: ElementVersionDigest): string {
  const rows = [...digest.rows].sort((a, b) => ordinal(a.uniqueId, b.uniqueId));
  let text = `${digest.scope}\n`;
  for (const row of rows) {
    const box = row.box
      ? [row.box.minX, row.box.minY, row.box.minZ, row.box.maxX, row.box.maxY, row.box.maxZ]
          .map(micro)
          .join(",")
      : "-";
    text += `${row.uniqueId}\t${row.versionGuid.toLowerCase()}\t${box}\n`;
  }
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface DigestElement {
  readonly uniqueId: string;
  readonly elementId: number;
}
export interface DigestDiff {
  readonly scope: string;
  /** Present after, absent before. */
  readonly arrived: ReadonlyArray<DigestElement>;
  /** Present before, absent after. */
  readonly departed: ReadonlyArray<DigestElement>;
  /** Both present; the box moved past `toleranceFeet` (or appeared or vanished). */
  readonly moved: ReadonlyArray<DigestElement>;
  /** Both present; the version GUID changed but the box did not move. */
  readonly changed: ReadonlyArray<DigestElement>;
  readonly unchanged: number;
  readonly toleranceFeet: number;
}
export const DEFAULT_TOLERANCE_FEET = 0.01;

type Box = NonNullable<ElementVersionRow["box"]>;
const boxMoved = (a: Box | null | undefined, b: Box | null | undefined, tolerance: number) => {
  if (!a || !b) return !a !== !b;
  return (["minX", "minY", "minZ", "maxX", "maxY", "maxZ"] as const).some(
    (axis) => Math.abs(a[axis] - b[axis]) > tolerance,
  );
};

export class MixedScopeError extends Error {}

/** Joins by unique ID (it survives a worksharing renumber); document identity is never compared. */
export function diffDigests(
  before: ElementVersionDigest,
  after: ElementVersionDigest,
  toleranceFeet = DEFAULT_TOLERANCE_FEET,
): DigestDiff {
  if (before.scope !== after.scope)
    throw new MixedScopeError(
      `Captures of scope ${before.scope} and ${after.scope} cannot be compared.`,
    );
  const element = (row: ElementVersionRow): DigestElement => ({
    uniqueId: row.uniqueId,
    elementId: row.elementId,
  });
  const remaining = new Map(before.rows.map((row) => [row.uniqueId, row]));
  const arrived: DigestElement[] = [];
  const moved: DigestElement[] = [];
  const changed: DigestElement[] = [];
  let unchanged = 0;
  for (const row of after.rows) {
    const old = remaining.get(row.uniqueId);
    if (!old) {
      arrived.push(element(row));
      continue;
    }
    remaining.delete(row.uniqueId);
    if (boxMoved(old.box, row.box, toleranceFeet)) moved.push(element(row));
    else if (old.versionGuid.toLowerCase() !== row.versionGuid.toLowerCase())
      changed.push(element(row));
    else unchanged++;
  }
  return {
    scope: after.scope,
    arrived,
    departed: [...remaining.values()].map(element),
    moved,
    changed,
    unchanged,
    toleranceFeet,
  };
}
