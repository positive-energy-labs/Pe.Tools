import type { ReadingName } from "@pe/host-contracts/agent";
import { Schema } from "effect";
import { loadSourceSchema, sourceChoice, stated } from "./imported-report.ts";

export { isManualJEnabled, MANUAL_J_DISABLED } from "@pe/host-contracts/agent";
export const MANUAL_J_OPT_IN_ENV = "PE_EXPERIMENTAL_MANUAL_J";
export const LOADS_CALCULATED = "loads.calculated" satisfies ReadingName;
export const CALCULATED_MARK = "Calculated (Manual J — not ACCA approved)";
export const NOT_APPROVED = "Not ACCA approved";
export const NO_TABLES = "Manual J tables are not installed for this firm.";

export const calculatedLoadsSchema = Schema.Struct({
  origin: Schema.Literal("calculated"),
  mark: Schema.Literal(CALCULATED_MARK),
  notice: Schema.Literal(NOT_APPROVED),
  reading: Schema.Literal(LOADS_CALCULATED),
  source: loadSourceSchema,
  tablesSha256: Schema.String,
  systems: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, ...stated })),
  building: Schema.Struct(stated),
});
export type CalculatedLoads = Schema.Schema.Type<typeof calculatedLoadsSchema>;

export const { choose: houseChoice, chosen: chosenHouse } = sourceChoice("house", "Manual J house");
