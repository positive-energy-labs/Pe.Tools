import { cacheDbSchema } from "./cache-db.schema.ts";
import type { SqliteMigration } from "./migrate.ts";
import { schemaDdl } from "./schema-ddl.ts";

export const CACHE_DB_MIGRATIONS: readonly SqliteMigration[] = [
  { id: "0001_cache_db_initial", sql: schemaDdl(cacheDbSchema) },
  {
    id: "0002_prune_unwired_tables",
    sql: [
      "job_dep",
      "job",
      "dep_state",
      "doc_change",
      "element_fts",
      "spatial_row",
      "spatial_rtree",
      "element_span",
      "model_version",
      "model_line",
    ]
      .map((table) => `DROP TABLE IF EXISTS ${table};`)
      .join("\n"),
  },
  {
    id: "0003_reading_kind_slot",
    sql: "CREATE INDEX IF NOT EXISTS idx_reading_kind_slot ON reading (kind, pointer_slot);",
  },
];
