export {
  CheckpointHistoryLimits,
  DEFAULT_MAX_HISTORY_BYTES,
  DEFAULT_MAX_POINTS_PER_DOCUMENT,
  HistoryOpening,
  MAX_KEEP_QUEUE,
  checkpointHistoryLayer,
  checkpointHistoryLayerWith,
  makeCheckpointHistory,
  type CheckpointHistoryLimitsConfig,
} from "./checkpoint-history.ts";
export { historyKv, historySubject } from "./schema.ts";
export {
  DesignAlternatives,
  MAX_ALTERNATIVES_PER_DOCUMENT,
  MAX_ALTERNATIVE_REVISIONS,
  designAlternativesLayer,
  makeDesignAlternatives,
  type AdoptResult,
  type AlternativeSummary,
  type AlternativeView,
  type ForkInput,
  type ReadingEvidence,
  type ReviseInput,
} from "./alternatives.ts";
export { mergeAdoption, type AdoptionSide, type Merge, type MergedConflict } from "./adoption.ts";
