import type { ReadingDeclaration, ReadingName, ReadingValue } from "@pe/host-contracts/agent";
import { Schema } from "effect";

export const LOADS_REPORT = "loads.report" satisfies ReadingName;

export const loadsReportReading = {
  fields: {
    CFMSupplyCooling: { unit: "cfm" },
    CFMSupplyHeating: { unit: "cfm" },
    CFMSupplyActual: { unit: "cfm" },
    RegistersCalculated: {},
    VentilationCFM: { unit: "cfm" },
    PeopleNumber: { unit: "people" },
    LightingWatts: { unit: "W" },
    EquipmentSensible: { unit: "Btu/h" },
    EquipmentLatent: { unit: "Btu/h" },
  },
} as const satisfies ReadingDeclaration;

const importedValueSchema = Schema.Struct({
  value: Schema.Finite,
  unit: Schema.optional(Schema.String),
});
type ImportedValue = Schema.Schema.Type<typeof importedValueSchema> & ReadingValue;

export const importedLoadReportSchema = Schema.Struct({
  origin: Schema.Literal("imported"),
  reading: Schema.Literal(LOADS_REPORT),
  source: Schema.Struct({ fileName: Schema.String, sha256: Schema.String }),
  rooms: Schema.Array(
    Schema.Struct({
      identifier: Schema.Int,
      number: Schema.NullOr(Schema.Finite),
      name: Schema.NullOr(Schema.String),
      values: Schema.Record(Schema.String, importedValueSchema),
      missing: Schema.Array(Schema.String),
    }),
  ),
});
export type ImportedLoadReport = Schema.Schema.Type<typeof importedLoadReportSchema>;
export type ImportedRoomValues = Readonly<Record<string, ImportedValue>>;
