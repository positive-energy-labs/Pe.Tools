export {
  classifySqliteErrorCode,
  isSqliteError,
  PeSqliteError,
  syncSqliteTransaction,
  toPeSqliteError,
  unwrapSqliteCause,
  type SqliteErrorCategory,
  type SyncTransactionDb,
} from "./error.ts";
export {
  applyEmbeddedMigrations,
  type ApplyMigrationsOptions,
  type ApplyMigrationsResult,
  type SqliteMigration,
} from "./migrate.ts";
export {
  decodeSafeInteger,
  openSqliteDatabase,
  type DrizzleDb,
  type OpenedSqliteDatabase,
  type OpenSqliteOptions,
  type SqliteSynchronousMode,
} from "./open.ts";
export {
  createAsyncWalCheckpointer,
  type AsyncWalCheckpointer,
  type SqliteCheckpointResult,
} from "./service.ts";
export { yieldEventLoop } from "./yield.ts";
export {
  closeAllSharedPeDbs,
  closeSharedPeDb,
  findOpenSharedPeDb,
  openPeDb,
  peDbFencePath,
  type FenceFs,
  type OpenPeDbOptions,
  type PeDbConnection,
  sharedPeDb,
  type PeDb,
  type PeDbAdmission,
  type PeDbReset,
} from "./pe-db.ts";
export { PE_DB_MIGRATIONS, PE_DB_TRIGGERS } from "./pe-db.migrations.ts";
export * as peDbSchema from "./pe-db.schema.ts";
export type { EvidenceAccess, EvidenceKind, OpAttemptState } from "./pe-db.schema.ts";
export { blob, reading, readingElement } from "./cache-db.schema.ts";
export { openCacheDbSync } from "./cache-db.ts";
