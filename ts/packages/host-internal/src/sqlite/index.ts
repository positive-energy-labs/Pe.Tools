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
  makeSqliteHandle,
  type AsyncWalCheckpointer,
  type SqliteCheckpointMode,
  type SqliteCheckpointResult,
  type SqliteHandle,
  type SqliteHandleConfig,
  type SqliteIntegrityResult,
} from "./service.ts";
export { yieldEventLoop, yieldEventLoopEffect } from "./yield.ts";
export {
  closeAllSharedPeDbs,
  closeSharedPeDb,
  findOpenSharedPeDb,
  openPeDb,
  peDbFencePath,
  resetPeDbDiscardFenceOffline,
  type FenceFs,
  type OfflineFenceResetResult,
  type OpenPeDbOptions,
  type PeDbConnection,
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
  writeSubject,
  type WorkMove,
} from "./pe-db-work.ts";
export { blob, reading, readingElement } from "./cache-db.schema.ts";
export { openCacheDbSync, recordBlobRow } from "./cache-db.ts";
