/**
 * Element version digests as a sync capture retains them (C# `ElementVersionDigest`, schema 2): decode the
 * stored gzip JSON, recompute the observed-inventory `ContentId`, and diff two captures by unique ID.
 * Pure apart from `gunzipSync`; the occurrence store (`sync-handoff.ts`) owns reading the bytes.
 */
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod";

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
const elementVersionDigestSchema = z.strictObject({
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
type ElementVersionRow = ElementVersionDigest["rows"][number];

export function decodeDigest(bytes: Uint8Array): ElementVersionDigest {
  const text = gunzipSync(bytes, { maxOutputLength: MAX_EXPANDED_BYTES }).toString("utf8");
  return elementVersionDigestSchema.parse(JSON.parse(text));
}

const ordinal = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** `floor(x * 1e6 + 0.5)`: the same IEEE operations C# runs, so both sides agree to the bit. */
const micro = (value: number) => Math.floor(value * 1e6 + 0.5).toString();
const axes = ["minX", "minY", "minZ", "maxX", "maxY", "maxZ"] as const;
/** Content identity and the engineering diff compare exactly the same observed facts. */
function canonicalRow({ uniqueId, versionGuid, box }: ElementVersionRow) {
  const bounds = box ? axes.map((axis) => micro(box[axis])).join(",") : "-";
  return `${uniqueId}\t${versionGuid.toLowerCase()}\t${bounds}\n`;
}

/**
 * C# `ElementVersionDigests.ContentId`: SHA-256 over the scope and, per row by ordinal unique ID, the
 * unique ID, lowercase version GUID and micro-foot box. Observed inventory only: never a version or parent.
 */
export function contentIdOf(digest: ElementVersionDigest): string {
  const rows = [...digest.rows].sort((a, b) => ordinal(a.uniqueId, b.uniqueId));
  let text = `${digest.scope}\n`;
  for (const row of rows) text += canonicalRow(row);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

interface DigestElement {
  readonly uniqueId: string;
  readonly elementId: number;
}
export interface DigestDiff {
  readonly scope: string;
  /** Present after, absent before. */
  readonly arrived: ReadonlyArray<DigestElement>;
  /** Present before, absent after. */
  readonly departed: ReadonlyArray<DigestElement>;
  /** Changed rows displayed as moves (including bounds appearing or vanishing). */
  readonly moved: ReadonlyArray<DigestElement>;
  /** All other changed rows, including small movements. */
  readonly changed: ReadonlyArray<DigestElement>;
  readonly unchanged: number;
  readonly unlocated: number;
}

// Display only. Both labels enter impact, including movements below this threshold.
const displayAsMove = (a: ElementVersionRow["box"], b: ElementVersionRow["box"]) => {
  if (!a || !b) return !a !== !b;
  return axes.some((axis) => Math.abs(a[axis] - b[axis]) > 0.01);
};

export class MixedScopeError extends Error {}

/** Joins by unique ID (it survives a worksharing renumber); document identity is never compared. */
export function diffDigests(before: ElementVersionDigest, after: ElementVersionDigest): DigestDiff {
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
  let unlocated = 0;
  for (const row of after.rows) {
    const old = remaining.get(row.uniqueId);
    if (!old) {
      arrived.push(element(row));
      continue;
    }
    remaining.delete(row.uniqueId);
    if (canonicalRow(old) === canonicalRow(row)) {
      unchanged++;
      if (!row.box) unlocated++;
    } else if (displayAsMove(old.box, row.box)) moved.push(element(row));
    else changed.push(element(row));
  }
  return {
    scope: after.scope,
    arrived,
    departed: [...remaining.values()].map(element),
    moved,
    changed,
    unchanged,
    unlocated,
  };
}
