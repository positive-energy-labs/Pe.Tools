import type { DuctsCriteriaValues } from "./duct-inputs.ts";

export const CRITERION_WORDS: Record<keyof DuctsCriteriaValues, string> = {
  velocityLimitFpm: "velocity limit",
  terminalDropInWg: "default terminal drop",
  autoJoinGapIn: "auto-join gap",
  healBoxIn: "heal box",
  splitPolicy: "split policy",
  allowanceInWg: "allowance",
};

export const criterionLabel = (key: keyof DuctsCriteriaValues) =>
  CRITERION_WORDS[key].charAt(0).toUpperCase() + CRITERION_WORDS[key].slice(1);

export function criterionLayerLabel([key, side]: readonly [
  keyof DuctsCriteriaValues,
  ("supply" | "return")?,
]) {
  return side ? `${criterionLabel(key)} ${side}` : criterionLabel(key);
}
