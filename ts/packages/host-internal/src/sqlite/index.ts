export { PeSqliteError, toPeSqliteError } from "./error.ts";
export {
  applyEmbeddedMigrations,
  type ApplyMigrationsOptions,
  type ApplyMigrationsResult,
  type SqliteMigration,
} from "./migrate.ts";
export {
  openSqliteDatabase,
  type DrizzleDb,
  type OpenedSqliteDatabase,
  type OpenSqliteOptions,
  type SqliteSynchronousMode,
} from "./open.ts";
export {
  makeSqliteHandle,
  type SqliteCheckpointMode,
  type SqliteCheckpointResult,
  type SqliteHandle,
  type SqliteHandleConfig,
  type SqliteIntegrityResult,
} from "./service.ts";
export { yieldEventLoop, yieldEventLoopEffect } from "./yield.ts";
export {
  closeSharedPeDb,
  openPeDb,
  sharedPeDb,
  type PeDb,
  type PeDbAdmission,
} from "./pe-db.ts";
export { PE_DB_MIGRATIONS, PE_DB_TRIGGERS } from "./pe-db.migrations.ts";
export * as peDbSchema from "./pe-db.schema.ts";
export type { OpAttemptState } from "./pe-db.schema.ts";
export {
  MAX_SAVED_BYTES,
  moveSubjects,
  peDbRouteDocumentStore,
  readSubject,
  recordPlace,
  writeSubject,
  type WorkMove,
} from "./pe-db-work.ts";
