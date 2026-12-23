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

const LoadLine = Schema.Struct({
  component: Schema.Literals([
    "windows",
    "skylights",
    "doors",
    "above-grade-walls",
    "partition-walls",
    "below-grade-walls",
    "ceilings",
    "floors",
    "infiltration",
    "room-ventilation",
    "occupants",
    "appliances",
    "ducts",
    "ventilation",
    "humidification",
    "piping",
    "blower",
    "glass-excursion",
    "moisture-migration",
  ]),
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
  systems: Schema.Array(SpaceLoad),
});
export type LoadReport = Schema.Schema.Type<typeof loadReportSchema>;
