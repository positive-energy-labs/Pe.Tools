import { Schema } from "effect";

const Id = Schema.NonEmptyString;
const Positive = Schema.Finite.check(Schema.isGreaterThan(0));
const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Fraction = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const Azimuth = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 360, exclusiveMaximum: true }),
);
const Color = Schema.Literals(["light", "medium", "dark"]);

const Conditions = Schema.Struct({
  latitudeDegrees: Schema.Finite,
  elevationFeet: Schema.Finite,
  soil: Schema.Struct({
    texture: Schema.Literals(["heavy", "light"]),
    moisture: Schema.Literals(["wet", "dry"]),
  }),
  heating: Schema.Struct({ outdoorF: Schema.Finite, indoorF: Schema.Finite }),
  cooling: Schema.Struct({
    outdoorF: Schema.Finite,
    indoorF: Schema.Finite,
    grainsDifference: Schema.Finite,
    dailyRange: Schema.Literals(["low", "medium", "high"]),
  }),
});

const DuctGroup = Schema.Struct({
  table: Schema.NonEmptyString,
  lookupFloorAreaSquareFeet: Positive,
  insulationRValue: NonNegative,
  leakage: Schema.Literals([
    "not-sealed",
    "partially-sealed",
    "sealed",
    "notably-sealed",
    "extremely-sealed",
  ]),
  surfaceArea: Schema.optionalKey(
    Schema.Struct({ supplySquareFeet: NonNegative, returnSquareFeet: NonNegative }),
  ),
  shareInLocation: Fraction,
});

const System = Schema.Struct({
  id: Id,
  name: Schema.String,
  coolingControl: Schema.Literals(["single-zone", "zoned"]),
  ducts: Schema.Array(DuctGroup),
  blowerHeatBtuh: NonNegative,
  pipeLossBtuh: NonNegative,
  humidificationBtuh: NonNegative,
  moistureMigrationBtuh: NonNegative,
});

const Zone = Schema.Struct({ id: Id, name: Schema.String, systemId: Id });

const Room = Schema.Struct({
  id: Id,
  name: Schema.String,
  zoneId: Id,
  floorAreaSquareFeet: Positive,
  volumeAboveGradeCubicFeet: NonNegative,
  volumeBelowGradeCubicFeet: NonNegative,
  occupants: NonNegative,
  applianceSensibleBtuh: NonNegative,
  applianceLatentBtuh: NonNegative,
});

const Roof = Schema.Struct({
  material: Schema.Literals([
    "asphalt-shingle",
    "wood-shake",
    "tile-or-slate",
    "metal",
    "membrane",
  ]),
  color: Color,
  radiantBarrier: Schema.Boolean,
});

const BufferSpace = Schema.Union([
  Schema.Struct({
    id: Id,
    kind: Schema.Literal("attic"),
    venting: Schema.Literals(["vented", "unvented", "encapsulated"]),
    roof: Roof,
    roofUValue: Positive,
  }),
  Schema.Struct({
    id: Id,
    kind: Schema.Literals(["crawlspace", "basement"]),
    vented: Schema.Boolean,
    wallUValue: Positive,
  }),
  Schema.Struct({ id: Id, kind: Schema.Literal("garage"), underConditionedSpace: Schema.Boolean }),
  Schema.Struct({
    id: Id,
    kind: Schema.Literal("known-temperature"),
    winterF: Schema.Finite,
    summerF: Schema.Finite,
  }),
]);

const surface = { id: Id, roomId: Id };
const weathered = {
  azimuthDegrees: Azimuth,
  massGroup: Schema.Literals(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K"]),
  color: Color,
};
const opaque = { ...surface, areaSquareFeet: Positive, uValue: Positive };

const Surface = Schema.Union([
  Schema.Struct({
    ...opaque,
    ...weathered,
    kind: Schema.Literal("exterior-wall"),
  }),
  Schema.Struct({
    ...surface,
    ...weathered,
    kind: Schema.Literal("below-grade-wall"),
    lengthFeet: Positive,
    heightFeet: Positive,
    depthBelowGradeFeet: NonNegative,
    aboveGradeBufferSpaceId: Schema.NullOr(Id),
    uValue: Positive,
  }),
  Schema.Struct({
    ...opaque,
    kind: Schema.Literals(["partition-wall", "partition-ceiling", "partition-floor"]),
    bufferSpaceId: Id,
    radiantHeated: Schema.Boolean,
  }),
  Schema.Struct({ ...opaque, kind: Schema.Literal("roof-ceiling"), roof: Roof }),
  Schema.Struct({
    ...opaque,
    kind: Schema.Literal("floor-over-open-air"),
    radiantHeated: Schema.Boolean,
  }),
  Schema.Struct({
    ...surface,
    kind: Schema.Literals(["slab-on-grade", "basement-slab"]),
    areaSquareFeet: Positive,
    exposedPerimeterFeet: NonNegative,
    depthBelowGradeFeet: NonNegative,
    shortestWidthFeet: Positive,
    edgeInsulation: Schema.Struct({ rValue: NonNegative, depthFeet: NonNegative }),
    underInsulation: Schema.Struct({ rValue: NonNegative, widthFeet: NonNegative }),
    radiantHeated: Schema.Boolean,
  }),
]);

const opening = { id: Id, surfaceId: Id, areaSquareFeet: Positive, uValue: Positive };
const glass = {
  ...opening,
  solarHeatGainCoefficient: Fraction,
  internalShade: Schema.NullOr(
    Schema.Struct({
      type: Schema.Literals(["blinds", "drapes", "shades"]),
      color: Color,
      position: Schema.Literals(["closed", "half-open"]),
      coverage: Fraction,
    }),
  ),
};

const Opening = Schema.Union([
  Schema.Struct({
    ...glass,
    kind: Schema.Literal("window"),
    panes: Schema.Literals([1, 2, 3]),
    insectScreen: Schema.NullOr(
      Schema.Struct({ side: Schema.Literals(["inside", "outside"]), coverage: Fraction }),
    ),
    sunScreenCoefficient: Schema.NullOr(Fraction),
    overhang: Schema.NullOr(
      Schema.Struct({
        depthFeet: Positive,
        aboveGlassTopFeet: NonNegative,
        aboveGlassBottomFeet: Positive,
      }),
    ),
  }),
  Schema.Struct({
    ...glass,
    kind: Schema.Literal("skylight"),
    azimuthDegrees: Azimuth,
    tiltDegrees: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 90 })),
    domed: Schema.Boolean,
    curb: Schema.NullOr(Schema.Struct({ areaSquareFeet: Positive, uValue: Positive })),
    shaft: Schema.NullOr(Schema.Struct({ areaSquareFeet: Positive, uValue: Positive })),
  }),
  Schema.Struct({ ...opening, kind: Schema.Literal("door") }),
]);

const Infiltration = Schema.Struct({
  storiesAboveGrade: Schema.Literals([1, 2, 3]),
  attached: Schema.Boolean,
  shieldingClass: Schema.Literals([1, 2, 3, 4, 5]),
  winterWindMph: Positive,
  summerWindMph: Positive,
  leakage: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("tightness"),
      tightness: Schema.Literals(["tight", "semi-tight", "average", "semi-loose", "loose"]),
      fireplaces: Schema.Array(
        Schema.Struct({ tightness: Schema.Literals(["tight", "semi-loose", "loose"]) }),
      ),
    }),
    Schema.Struct({ kind: Schema.Literal("leakage-area"), at4PascalsSquareInches: Positive }),
    Schema.Struct({
      kind: Schema.Literal("blower-door"),
      testCfm: Positive,
      testPascals: Positive,
      exponent: Positive,
    }),
    Schema.Struct({ kind: Schema.Literal("target-ach50"), airChangesPerHour: Positive }),
  ]),
});

const Ventilation = Schema.Struct({
  id: Id,
  exhaustCfm: NonNegative,
  supply: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("none") }),
    Schema.Struct({ kind: Schema.Literal("return-duct"), systemId: Id, cfm: Positive }),
    Schema.Struct({
      kind: Schema.Literal("rooms"),
      rooms: Schema.Array(Schema.Struct({ roomId: Id, cfm: Positive })),
    }),
  ]),
  recovery: Schema.Struct({
    heatingSensible: Fraction,
    coolingSensible: Fraction,
    coolingLatent: Fraction,
  }),
});

export const houseSchema = Schema.Struct({
  conditions: Conditions,
  systems: Schema.Array(System),
  zones: Schema.Array(Zone),
  rooms: Schema.Array(Room),
  bufferSpaces: Schema.Array(BufferSpace),
  surfaces: Schema.Array(Surface),
  openings: Schema.Array(Opening),
  infiltration: Infiltration,
  ventilation: Schema.Array(Ventilation),
});

export type House = Schema.Schema.Type<typeof houseSchema>;
export type HouseSurface = House["surfaces"][number];
export type HouseSystem = House["systems"][number];
