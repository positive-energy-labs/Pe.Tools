import {
  decisionKey,
  decisionKeyCode,
  decisionSubject,
  type DecisionsReading,
  type ReadingDeclaration,
  type ReadingName,
  type ReadingValue,
} from "@pe/host-contracts/agent";
import { Option, Schema } from "effect";

export const LOADS_REPORT = "loads.report" satisfies ReadingName;
export const LOADS_SYSTEMS = "loads.systems" satisfies ReadingName;
export const IMPORTED_MARK = "Imported (RHVAC)";

export const reportRoomFields = {
  CFMSupplyCooling: { unit: "cfm" },
  CFMSupplyHeating: { unit: "cfm" },
  CFMSupplyActual: { unit: "cfm" },
  RegistersCalculated: {},
  VentilationCFM: { unit: "cfm" },
  PeopleNumber: { unit: "people" },
  LightingWatts: { unit: "W" },
  EquipmentSensible: { unit: "Btu/h" },
  EquipmentLatent: { unit: "Btu/h" },
} as const satisfies ReadingDeclaration["fields"];
export const loadsReportReading = {
  fields: { ...reportRoomFields, System: { label: "system" } },
} as const satisfies ReadingDeclaration;

const load = (label: string) => ({ label, unit: "Btu/h", tolerance: 1 });
const airflow = (label: string) => ({ label, unit: "cfm" });
const degrees = (label: string) => ({ label, unit: "°F" });
const humidity = (label: string) => ({ label, unit: "%" });
export const outdoorFields = {
  SummerOutdoorDryBulb: degrees("summer outdoor dry bulb"),
  SummerOutdoorWetBulb: degrees("summer outdoor wet bulb"),
  WinterOutdoorDryBulb: degrees("winter outdoor dry bulb"),
} satisfies ReadingDeclaration["fields"];
export const capacityFields = {
  CapacityHeating: load("heating capacity"),
  CapacityCooling: load("cooling capacity"),
  SensibleCapacity: load("sensible capacity"),
  LatentCapacity: load("latent capacity"),
} satisfies ReadingDeclaration["fields"];
export const loadsSystemsReading = {
  fields: {
    CalculatedHeatingLoad: load("heating load"),
    CalculatedCoolingSensibleLoadAverage: load("average sensible load"),
    CalculatedCoolingLatentLoadAverage: load("average latent load"),
    CalculatedCoolingSensibleLoadPeak: load("peak sensible load"),
    CalculatedCoolingLatentLoadPeak: load("peak latent load"),
    CalculatedRoomsOnlyLatentGainAverage: load("average latent gain, rooms only"),
    CalculatedRoomsOnlyLatentGainPeak: load("peak latent gain, rooms only"),
    MiscellaneousReturnLatentGain: load("typed return latent gain"),
    MiscellaneousSupplyLatentGain: load("typed supply latent gain"),
    CalculatedPeakMethodForSystem: { label: "system uses peak loads" },
    CalculatedPeakMethodForRooms: { label: "rooms use peak loads" },
    CalculatedHeatingSupplyCFM: airflow("heating airflow"),
    CalculatedCoolingSupplyCFMAverage: airflow("average cooling airflow"),
    CalculatedCoolingSupplyCFMPeak: airflow("peak cooling airflow"),
    CalculatedActualSystemCFM: airflow("actual airflow"),
    SummerIndoorDryBulb: degrees("summer indoor dry bulb"),
    SummerIndoorRelativeHumidity: humidity("summer indoor humidity"),
    WinterIndoorDryBulb: degrees("winter indoor dry bulb"),
    WinterIndoorRelativeHumidity: humidity("winter indoor humidity"),
    ...outdoorFields,
    ...capacityFields,
  },
} satisfies ReadingDeclaration;
export const buildingFields = {
  BuildingHeatingLoad: load("building heating load"),
  BuildingHeatingLoadRecommended: load("building recommended heating load"),
  BuildingCoolingLoadNet: load("building net cooling load"),
  BuildingCoolingLoadRecommended: load("building recommended cooling load"),
  BuildingArea: { unit: "ft²" },
  PeopleInBuilding: { unit: "people" },
} satisfies ReadingDeclaration["fields"];

const importedValueSchema = Schema.Struct({
  value: Schema.Union([Schema.Finite, Schema.Boolean]),
  unit: Schema.optional(Schema.String),
});
type ImportedValue = Schema.Schema.Type<typeof importedValueSchema> & ReadingValue;
export const stated = {
  values: Schema.Record(Schema.String, importedValueSchema),
  missing: Schema.Array(Schema.String),
};
const numbered = {
  identifier: Schema.Int,
  number: Schema.NullOr(Schema.Finite),
  name: Schema.NullOr(Schema.String),
  ...stated,
};
export const loadSourceSchema = Schema.Struct({ fileName: Schema.String, sha256: Schema.String });

export const importedLoadReportSchema = Schema.Struct({
  origin: Schema.Literal("imported"),
  reading: Schema.Literal(LOADS_REPORT),
  source: loadSourceSchema,
  rooms: Schema.Array(Schema.Struct({ ...numbered, system: Schema.NullOr(Schema.Int) })),
  systems: Schema.Array(Schema.Struct(numbered)),
  building: Schema.Struct(stated),
});
export type ImportedLoadReport = Schema.Schema.Type<typeof importedLoadReportSchema>;
export type ImportedValues = Readonly<Record<string, ImportedValue>>;

type LoadSource = Schema.Schema.Type<typeof loadSourceSchema>;
export function sourceChoice(cell: string, label: string) {
  const key = decisionKey({
    product: "loads",
    cell,
    subject: decisionSubject({ keyKind: "name", key: ["project"] }),
  });
  const about = { key, label };
  return {
    choose: ({ fileName, sha256 }: LoadSource, path: string) => ({
      kind: "value" as const,
      ...about,
      value: { fileName, sha256 },
      why: "",
      citations: [{ path, sha256, label: fileName }],
    }),
    none: { kind: "withdrawal" as const, ...about, why: "" },
    chosen(decisions: DecisionsReading["decisions"]) {
      const held = decisions.find((entry) => decisionKeyCode(entry.key) === decisionKeyCode(key));
      const decision = held?.inEffect?.decision;
      return {
        source:
          decision?.kind === "value"
            ? Option.getOrNull(Schema.decodeUnknownOption(loadSourceSchema)(decision.value))
            : null,
        contested: held?.contested ?? false,
        saw: held?.replaces ?? [],
      };
    },
  };
}
export const {
  choose: reportChoice,
  none: noReportChoice,
  chosen: chosenReport,
} = sourceChoice("report", "Load report");
