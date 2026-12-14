import type { Tier } from "./model.ts";
export { TIERS, type Tier } from "./model.ts";
export * from "@pe/ducts-domain/fans/calc/tiers";
const TIER_TONE: Record<Tier, "done" | "caution" | "alarm"> = {
  taken: "done",
  accept: "caution",
  preview: "alarm",
};
export const tierTone = (tier: Tier) => TIER_TONE[tier];
