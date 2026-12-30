import type { SqliteMigration } from "./migrate.ts";
import { kv, peDbSchema } from "./pe-db.schema.ts";
import { schemaDdl } from "./schema-ddl.ts";
import { documentLineageV1 } from "./schema-revit.ts";

export const PE_DB_TRIGGERS = [
  "op_attempt_dispatch_sticky",
  "op_attempt_outcome_immutable",
  "op_attempt_native_cancelled_evidence_insert",
  "op_attempt_native_cancelled_evidence_update",
  "command_dispatch_sticky",
] as const;

const peDbTriggers = `
-- Once dispatched, an attempt stays dispatched: its dispatch time never clears or moves.
CREATE TRIGGER op_attempt_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON op_attempt
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NOT OLD.dispatched_ms
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_dispatch_sticky: a dispatched attempt keeps its dispatch time');
END;

-- A dispatched cancelled native outcome requires evidence on both INSERT and UPDATE.
CREATE TRIGGER op_attempt_native_cancelled_evidence_insert
BEFORE INSERT ON op_attempt
WHEN NEW.kind = 'native'
  AND NEW.state = 'cancelled'
  AND NEW.dispatched_ms IS NOT NULL
  AND NEW.evidence_sha IS NULL
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_native_cancelled_evidence: a dispatched cancelled native outcome requires evidence');
END;

CREATE TRIGGER op_attempt_native_cancelled_evidence_update
BEFORE UPDATE ON op_attempt
WHEN NEW.kind = 'native'
  AND NEW.state = 'cancelled'
  AND NEW.dispatched_ms IS NOT NULL
  AND NEW.evidence_sha IS NULL
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_native_cancelled_evidence: a dispatched cancelled native outcome requires evidence');
END;

-- A native outcome settled with evidence is final: no later write changes its state or evidence.
CREATE TRIGGER op_attempt_outcome_immutable
BEFORE UPDATE ON op_attempt
WHEN OLD.kind = 'native'
  AND OLD.state IN ('succeeded', 'failed', 'cancelled')
  AND OLD.evidence_sha IS NOT NULL
  AND (NEW.state IS NOT OLD.state OR NEW.evidence_sha IS NOT OLD.evidence_sha)
BEGIN
  SELECT RAISE(ABORT, 'op_attempt_outcome_immutable: a settled native outcome is final');
END;

CREATE TRIGGER command_dispatch_sticky
BEFORE UPDATE OF dispatched_ms ON command
WHEN OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS NULL
BEGIN
  SELECT RAISE(ABORT, 'command_dispatch_sticky: a dispatched command stays dispatched');
END;
`;

const { run, runStep, evidence, place, pointer, notice, activity, machine, ...base } = peDbSchema;
const initial = { ...base, documentLineage: documentLineageV1 };

const sevenNounsAlter =
  'ALTER TABLE "document_lineage" ADD COLUMN "kind" text;\n' +
  'ALTER TABLE "document_lineage" ADD COLUMN "document_key" text;\n' +
  'ALTER TABLE "document_lineage" ADD COLUMN "payload_json" text;\n' +
  'CREATE INDEX "document_lineage_kind" ON "document_lineage" ("kind");';

export const PE_DB_MIGRATIONS: readonly SqliteMigration[] = [
  {
    id: "0001_pe_db",
    sql: schemaDdl(initial, { strict: true, withoutRowId: [kv] }) + peDbTriggers,
  },
  { id: "0002_runs", sql: schemaDdl({ run, runStep }, { strict: true }) },
  { id: "0003_evidence", sql: schemaDdl({ evidence }, { strict: true }) },
  {
    id: "0004_seven_nouns",
    sql: `${schemaDdl({ place, pointer, notice, activity, machine }, { strict: true })}\n${sevenNounsAlter}`,
  },
];
