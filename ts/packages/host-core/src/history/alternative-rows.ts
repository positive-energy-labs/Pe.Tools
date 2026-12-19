/**
 * The durable rows of `DesignAlternatives` in pe.db `kv`: a head per alternative, one immutable row
 * per revision, a unique name index, a per-document index and an adoption log. Every row names
 * content (`BlobStore` sha256) that was written before it.
 */
import {
  alternativeEvidenceSchema,
  adoptionRecordSchema,
  documentKeySchema,
  type alternativeListSchema,
  type WorkKey,
  workKeySchema,
} from "@pe/host-contracts/agent";
import { and, asc, eq, gte, lt } from "drizzle-orm";
import { z } from "zod";
import type { WorkAdoption } from "../services.ts";
import type { CoreDb } from "../ports.ts";
import { padSeq } from "./answer-timeline.ts";
import { historyKv } from "./schema.ts";

export const NS_HEAD = "alternative";
export const NS_REV = "alternative_rev";
/** `${document}\0${name}` → id: the primary key makes a second alternative of one name impossible. */
export const NS_NAME = "alternative_name";
export const NS_DOC = "alternative_doc";
export const NS_ADOPT = "alternative_adopt";
export const NS_PIN = "space_pin";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const contentSchema = z.strictObject({
  key: workKeySchema,
  sha256: sha256Schema,
  sizeBytes: z.int().nonnegative(),
});
export const headSchema = z.strictObject({
  document: documentKeySchema,
  alternativeId: z.uuid(),
  name: z.string(),
  basePointId: z.string().min(1),
  parent: z.strictObject({ alternativeId: z.uuid(), revision: z.int() }).nullable(),
  createdAtMs: z.int(),
  latest: z.int().nonnegative(),
  base: z.array(contentSchema.extend({ revision: z.int().nonnegative() })),
});
export const revisionSchema = z.strictObject({
  revision: z.int().nonnegative(),
  atMs: z.int(),
  author: z.string(),
  work: z.array(contentSchema),
  evidence: z.array(alternativeEvidenceSchema),
});
export type Head = z.infer<typeof headSchema>;
export type Revision = z.infer<typeof revisionSchema>;
export type AlternativeEvidence = z.infer<typeof alternativeEvidenceSchema>;
export type AlternativeSummary = z.infer<typeof alternativeListSchema>["alternatives"][number];

export const summarize = (head: Head, rev: Revision, adoptions: unknown[]): AlternativeSummary => ({
  document: head.document,
  alternativeId: head.alternativeId,
  name: head.name,
  revision: rev.revision,
  latest: head.latest,
  basePointId: head.basePointId,
  parent: head.parent,
  createdAtMs: head.createdAtMs,
  atMs: rev.atMs,
  work: rev.work,
  evidence: rev.evidence,
  adoptions: adoptions.flatMap((raw) => {
    const parsed = adoptionRecordSchema.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  }),
});
/** Evidence by kind and id: a later copy of one reading or pin replaces the earlier. */
export const mergeEvidence = (
  before: ReadonlyArray<AlternativeEvidence>,
  added: ReadonlyArray<AlternativeEvidence>,
) => {
  const byId = new Map(before.map((e) => [`${e.kind}:${e.id}`, e]));
  for (const e of added) byId.set(`${e.kind}:${e.id}`, e);
  return [...byId.values()];
};

export const parseRow = <T>(schema: z.ZodType<T>, raw: string | undefined): T | null => {
  if (raw === undefined) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};
export const revKey = (id: string, revision: number) => `${id}\0${padSeq(revision)}`;
export const between = (tx: CoreDb, ns: string, prefix: string) =>
  tx
    .select({ key: historyKv.key, value: historyKv.value })
    .from(historyKv)
    .where(
      and(
        eq(historyKv.ns, ns),
        gte(historyKv.key, `${prefix}\0`),
        lt(historyKv.key, `${prefix}\x01`),
      ),
    )
    .orderBy(asc(historyKv.key))
    .all();
export const insert = (tx: CoreDb, ns: string, key: string, value: unknown) =>
  tx
    .insert(historyKv)
    .values({ ns, key, value: typeof value === "string" ? value : JSON.stringify(value) })
    .returning({ key: historyKv.key })
    .all();
/** Work owns the transaction and supplies the revisions it actually wrote. */
export const adoptionHead = (
  tx: CoreDb,
  { alternativeId, revision }: WorkAdoption["alternative"],
) => {
  const row = tx
    .select({ value: historyKv.value })
    .from(historyKv)
    .where(and(eq(historyKv.ns, NS_HEAD), eq(historyKv.key, alternativeId)))
    .get();
  const head = parseRow(headSchema, row?.value);
  return head?.alternativeId === alternativeId && head.latest === revision ? head : null;
};
export const recordAdoption = (
  tx: CoreDb,
  { alternative: { alternativeId, revision }, skipped }: WorkAdoption,
  written: ReadonlyArray<{ readonly key: WorkKey; readonly revision: number }>,
  atMs: number,
) => {
  const record = adoptionRecordSchema.parse({
    kind: skipped.length ? "adopted-with-skips" : "adopted",
    revision,
    atMs,
    skipped,
    published: written.map(({ key, revision }) => ({ key, revision })),
  });
  insert(tx, NS_ADOPT, revKey(alternativeId, between(tx, NS_ADOPT, alternativeId).length), record);
};

export const upsert = (tx: CoreDb, ns: string, key: string, value: unknown) => {
  const text = JSON.stringify(value);
  tx.insert(historyKv)
    .values({ ns, key, value: text })
    .onConflictDoUpdate({ target: [historyKv.ns, historyKv.key], set: { value: text } })
    .returning({ key: historyKv.key })
    .all();
};
