import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const evidenceKinds = ["model", "pixels"] as const;
export type EvidenceKind = (typeof evidenceKinds)[number];

export const evidenceAccesses = ["shared", "owner-local"] as const;
export type EvidenceAccess = (typeof evidenceAccesses)[number];

export const evidence = sqliteTable(
  "evidence",
  {
    id: text("id").primaryKey(),
    sha256: text("sha256").notNull(),
    kind: text("kind", { enum: evidenceKinds }).notNull(),
    access: text("access", { enum: evidenceAccesses }).notNull(),
    mimeType: text("mime_type").notNull(),
    bytes: integer("bytes").notNull(),
    width: integer("width"),
    height: integer("height"),
    modelBoundsJson: text("model_bounds_json"),
    documentKey: text("document_key"),
    revision: text("revision"),
    sourceLabel: text("source_label").notNull(),
    annotationsJson: text("annotations_json"),
    createdAt: text("created_at").notNull(),
    runId: text("run_id"),
  },
  (t) => [
    index("evidence_sha256").on(t.sha256),
    index("evidence_created").on(t.createdAt),
    index("evidence_run").on(t.runId),
    check("evidence_id", sql`length(${t.id}) > 0`),
    check("evidence_sha256", sql`length(${t.sha256}) = 64`),
    check("evidence_kind", sql`${t.kind} IN ('model', 'pixels')`),
    check("evidence_access", sql`${t.access} IN ('shared', 'owner-local')`),
    check("evidence_bytes", sql`${t.bytes} >= 0`),
    check(
      "evidence_model_bounds",
      sql`${t.modelBoundsJson} IS NULL OR json_valid(${t.modelBoundsJson})`,
    ),
    check(
      "evidence_annotations",
      sql`${t.annotationsJson} IS NULL OR json_valid(${t.annotationsJson})`,
    ),
  ],
);
