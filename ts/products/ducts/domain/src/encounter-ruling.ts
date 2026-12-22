import type { Author } from "@pe/host-contracts/agent/author";
export interface EncounterRuling {
  at: { elementId: number; connector: number };
  verdict: "accepted" | "refused";
  by: Author;
  ref: string;
}
export const ENCOUNTER_KEY = (at: EncounterRuling["at"]) =>
  `encounter:${at.elementId}:${at.connector}`;
