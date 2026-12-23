import { Schema } from "effect";

const load = {
  heatingBtuh: Schema.Finite,
  sensibleBtuh: Schema.Finite,
  latentBtuh: Schema.Finite,
};

const Load = Schema.Struct(load);
export type Load = Schema.Schema.Type<typeof Load>;

const TraceStep = Schema.Struct({
  quantity: Schema.String,
  value: Schema.Finite,
  unit: Schema.String,
  basis: Schema.Literals(["input", "table", "formula"]),
  reference: Schema.String,
});
export type TraceStep = Schema.Schema.Type<typeof TraceStep>;

export const FORM_J1_LINE = {
  windows: "6a",
  skylights: "6b",
  doors: "7",
  "above-grade-walls": "8",
  "partition-walls": "8",
  "below-grade-walls": "9",
  ceilings: "10",
  floors: "11",
  infiltration: "12",
  "room-ventilation": "12",
  occupants: "13a",
  appliances: "13d",
  ducts: "15",
  ventilation: "16",
  humidification: "17",
  piping: "18",
  blower: "19",
  "glass-excursion": "20",
  "moisture-migration": "20",
} as const;

const LoadLine = Schema.Struct({
  component: Schema.Literals(Object.keys(FORM_J1_LINE) as (keyof typeof FORM_J1_LINE)[]),
  subjectId: Schema.String,
  ...load,
  trace: Schema.Array(TraceStep),
});
export type LoadLine = Schema.Schema.Type<typeof LoadLine>;

const SpaceLoad = Schema.Struct({
  id: Schema.String,
  glass: Schema.Struct({
    procedure: Schema.Literals(["average", "peak"]),
    hourlyBtuh: Schema.Array(Schema.Finite),
    adequateExposureDiversity: Schema.Boolean,
  }),
  lines: Schema.Array(LoadLine),
  subtotal: Load,
  total: Load,
});
export type SpaceLoad = Schema.Schema.Type<typeof SpaceLoad>;

export const loadReportSchema = Schema.Struct({
  rooms: Schema.Array(SpaceLoad),
  zones: Schema.Array(SpaceLoad),
  systems: Schema.Array(
    Schema.Struct({ ...SpaceLoad.fields, latentForEquipmentBtuh: Schema.Finite }),
  ),
});
export type LoadReport = Schema.Schema.Type<typeof loadReportSchema>;
