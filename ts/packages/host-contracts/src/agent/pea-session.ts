import { Schema } from "effect";

export const RunPhase = Schema.Literals([
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
export type RunPhase = typeof RunPhase.Type;
export const isActiveRun = (phase: string) =>
  phase === "starting" || phase === "running" || phase === "waiting";
