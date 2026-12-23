import { Schema } from "effect";

const Id = Schema.NonEmptyString;
const Positive = Schema.Finite.check(Schema.isGreaterThan(0));
const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Fraction = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const Azimuth = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 360, exclusiveMaximum: true }),
);
const Coverage = Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1));
const Color = Schema.Literals(["light", "medium", "dark"]);
const WallColor = Schema.Literals(["light", "medium", "dark", "always-shaded"]);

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
  serves: Schema.Literals(["heating", "cooling", "both"]),
  lookupFloorAreaSquareFeet: Schema.Struct({ heating: Positive, cooling: Positive }),
  insulationRValue: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(2)),
  leakage: Schema.Literals([
    "not-sealed",
    "partially-sealed",
    "sealed",
    "notably-sealed",
    "extremely-sealed",
  ]),
  leakageTested: Schema.Boolean,
  extent: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("share"), share: Fraction }),
    Schema.Struct({
      kind: Schema.Literal("areas"),
      supplySquareFeet: NonNegative,
      returnSquareFeet: NonNegative,
    }),
    Schema.Struct({
      kind: Schema.Literal("risers"),
      count: Positive,
      stories: Schema.Literals([1, 1.5, 2, 2.5, 3]),
    }),
  ]),
});

const System = Schema.Struct({
  id: Id,
  name: Schema.String,
  coolingControl: Schema.Literals(["single-zone", "zoned", "unit-for-one-room"]),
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
  heated: Schema.Boolean,
  cooled: Schema.Boolean,
  floorAreaSquareFeet: Positive,
  volumeAboveGradeCubicFeet: NonNegative,
  occupants: NonNegative,
  applianceSensibleBtuh: NonNegative,
  applianceLatentBtuh: NonNegative,
});

const Roof = Schema.Struct({
  material: Schema.Literals([
    "asphalt-shingle",
    "wood-shake",
    "tile-slate-or-concrete",
    "metal",
    "tar-and-gravel",
    "membrane",
  ]),
  color: Schema.Literals(["dark", "light", "white"]),
});

const BufferSpace = Schema.Union([
  Schema.Struct({
    id: Id,
    kind: Schema.Literal("attic"),
    venting: Schema.Literals(["unvented", "vented", "fan-or-extra-vents"]),
    roof: Roof,
    radiantBarrier: Schema.Boolean,
  }),
  Schema.Struct({ id: Id, kind: Schema.Literal("encapsulated-attic") }),
  Schema.Struct({
    id: Id,
    kind: Schema.Literals(["crawlspace", "basement"]),
    vented: Schema.Boolean,
    wallUValue: Positive,
  }),
  Schema.Struct({
    id: Id,
    kind: Schema.Literal("garage"),
    doorOpen: Schema.Literals(["hours-a-day", "minutes-a-day"]),
  }),
  Schema.Struct({
    id: Id,
    kind: Schema.Literal("sunroom"),
    glass: Schema.Literals(["clear", "selective"]),
  }),
  Schema.Struct({
    id: Id,
    kind: Schema.Literal("known-temperature"),
    winterF: Schema.Finite,
    summerF: Schema.Finite,
  }),
]);

const surface = { id: Id, roomId: Id };
const MassGroup = Schema.Literals(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K"]);
const weathered = { azimuthDegrees: Azimuth, massGroup: MassGroup, color: WallColor };
const opaque = { ...surface, areaSquareFeet: Positive, uValue: Positive };
const framedFloor = { ...opaque, uValueWhileFloorHeats: Schema.NullOr(Positive) };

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
    aboveGradeUValue: Positive,
    belowGradeUValue: Positive,
  }),
  Schema.Struct({
    ...opaque,
    kind: Schema.Literal("partition-wall"),
    bufferSpaceId: Id,
    massGroup: MassGroup,
  }),
  Schema.Struct({
    ...opaque,
    kind: Schema.Literal("partition-ceiling"),
    bufferSpaceId: Id,
  }),
  Schema.Struct({
    ...framedFloor,
    kind: Schema.Literal("partition-floor"),
    bufferSpaceId: Id,
  }),
  Schema.Struct({
    ...opaque,
    kind: Schema.Literal("roof-ceiling"),
    construction: Schema.Literals(["deck-on-beams", "deck-on-joists"]),
    insulationRValue: NonNegative,
    roof: Roof,
  }),
  Schema.Struct({ ...framedFloor, kind: Schema.Literal("floor-over-open-air") }),
  Schema.Struct({
    ...surface,
    kind: Schema.Literal("slab"),
    areaSquareFeet: Positive,
    exposedPerimeterFeet: NonNegative,
    depthBelowGradeFeet: NonNegative,
    wholeFloorShortestWidthFeet: Positive,
    edgeInsulation: Schema.NullOr(Schema.Struct({ rValue: Positive, depthFeet: Positive })),
    underInsulation: Schema.NullOr(Schema.Struct({ rValue: Positive, widthFeet: Positive })),
    radiantHeated: Schema.Boolean,
  }),
]);

const opening = { id: Id, surfaceId: Id, areaSquareFeet: Positive, uValue: Positive };
const glass = {
  ...opening,
  solarHeatGainCoefficient: Fraction,
  internalShade: Schema.NullOr(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal("blinds"),
        color: Color,
        slats: Schema.Literals(["closed", "45-degrees"]),
      }),
      Schema.Struct({
        type: Schema.Literal("roller-shade"),
        fabric: Schema.Literals(["dark", "translucent", "white"]),
        coverage: Coverage,
      }),
      Schema.Struct({
        type: Schema.Literal("drapes"),
        openness: Schema.Literals(["high", "average", "low"]),
        coverage: Coverage,
      }),
    ]),
  ),
};

const Opening = Schema.Union([
  Schema.Struct({
    ...glass,
    kind: Schema.Literal("window"),
    style: Schema.Literals(["standard", "bay", "garden"]),
    ratedAsUnit: Schema.Boolean,
    panes: Schema.Literals([1, 2, 3]),
    screen: Schema.NullOr(
      Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("insect"),
          side: Schema.Literals(["inside", "outside"]),
          coverage: Coverage,
        }),
        Schema.Struct({ kind: Schema.Literal("sun"), shadingCoefficient: Fraction }),
      ]),
    ),
    overhang: Schema.NullOr(
      Schema.Struct({
        depthFeet: Positive,
        aboveGlassFeet: NonNegative,
        glassHeightFeet: Positive,
      }),
    ),
  }),
  Schema.Struct({
    ...glass,
    kind: Schema.Literal("skylight"),
    panes: Schema.Literals([1, 2, 3]),
    azimuthDegrees: Azimuth,
    tiltDegrees: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 90 })),
    uValueCovers: Schema.Literals(["panel", "dome-material"]),
    curb: Schema.NullOr(Schema.Struct({ areaSquareFeet: Positive, uValue: Positive })),
    shaft: Schema.NullOr(Schema.Struct({ areaSquareFeet: Positive, uValue: Positive })),
  }),
  Schema.Struct({ ...opening, kind: Schema.Literal("door") }),
]);

const Tightness = Schema.Literals(["tight", "semi-tight", "average", "semi-loose", "loose"]);

const fireplaces = Schema.Array(Schema.Struct({ tightness: Tightness }));
const windDriven = {
  shieldingClass: Schema.Literals([1, 2, 3, 4, 5]),
  winterWindMph: Positive,
  summerWindMph: Positive,
};

const Infiltration = Schema.Struct({
  storiesAboveGrade: Schema.Literals([1, 1.5, 2, 2.5, 3]),
  exposures: Schema.Literals(["one-or-two", "three-or-four"]),
  leakage: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("tightness"), tightness: Tightness, fireplaces }),
    Schema.Struct({
      kind: Schema.Literal("known-air-changes"),
      winterPerHour: NonNegative,
      summerPerHour: NonNegative,
      fireplaces,
    }),
    Schema.Struct({
      ...windDriven,
      kind: Schema.Literal("leakage-area"),
      at4PascalsSquareInches: Positive,
      fireplaces,
    }),
    Schema.Struct({
      ...windDriven,
      kind: Schema.Literal("blower-door"),
      testCfm: Positive,
      testPascals: Positive,
      exponent: Positive,
    }),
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
