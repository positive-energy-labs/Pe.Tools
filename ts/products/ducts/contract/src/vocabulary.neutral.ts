// C# owns DuctFanVocabulary. The repo guard checks values, order and types against its projection.
export const DUCT_UNIT_KINDS = [
  "fan-coil",
  "air-handler",
  "erv",
  "muas",
  "dehumidifier",
  "other",
] as const;
export type DuctUnitKind = (typeof DUCT_UNIT_KINDS)[number];

export const FAN_BLOCKER_KINDS = [
  "open-end",
  "inferred-join",
  "unknown-drop",
  "no-flow",
  "flow-mismatch",
  "shared-leg",
  "class-change",
  "not-priced",
  "implausible-loss",
  "equipment-pairing",
  "backflow",
  "direction-mismatch",
] as const;
export type FanBlockerKind = (typeof FAN_BLOCKER_KINDS)[number];
