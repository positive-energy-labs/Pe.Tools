import { cacheDbSchema } from "./cache-db.schema.ts";
import type { SqliteMigration } from "./migrate.ts";
import { schemaDdl } from "./schema-ddl.ts";

export const CACHE_DB_MIGRATIONS: readonly SqliteMigration[] = [
  { id: "0001_cache_db_initial", sql: schemaDdl(cacheDbSchema) },
];
