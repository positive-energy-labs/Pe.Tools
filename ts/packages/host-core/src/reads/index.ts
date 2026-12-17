export { FactClock, makeFactClock, type FactClockService } from "./fact-clock.ts";
export {
  collectFeedDeps,
  FeedDepsNoopLayer,
  makeFeedDepsCollector,
  recordFeedDep,
  recordFeedDeps,
} from "./feed-deps.ts";
export {
  defineRead,
  readValue,
  makeReadRegistry,
  ReadRegistry,
  type ReadRegistryService,
  type RegisteredRead,
} from "./registry.ts";
export {
  assessAnswerFreshness,
  consumedWorkRevisions,
  type AnswerRecalculationStatus,
  type WorkRevisionDrift,
} from "./freshness.ts";
export { ReadDoorLive, ReadDoorMaxRetries } from "./door.ts";
export { FeedDeps, ReadDoor, type Flight, type ReadDefinition, type ReadR } from "../services.ts";
