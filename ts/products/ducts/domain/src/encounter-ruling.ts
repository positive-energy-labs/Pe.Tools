import type { Author } from "@pe/host-contracts/agent/author";
export { encounterKey as ENCOUNTER_KEY } from "@pe/ducts-contract/finding-key.neutral";
export interface EncounterRuling {
  at: { uniqueId: string; connector: number };
  verdict: "accepted" | "refused";
  by: Author;
  ref: string;
}
