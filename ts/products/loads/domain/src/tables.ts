import { Schema } from "effect";

const Numbers = Schema.Array(Schema.Finite);
const Curve = Schema.Struct({ at: Numbers, values: Numbers });
const Grid = Schema.Struct({ rows: Numbers, columns: Numbers, values: Schema.Array(Numbers) });
const ByDailyRange = <S extends Schema.Top>(value: S) =>
  Schema.Struct({ low: value, medium: value, high: value });
const ByShade = <S extends Schema.Top>(value: S) => Schema.Struct({ bare: value, shaded: value });
const ByLeakage = <S extends Schema.Top>(value: S) =>
  Schema.Struct({
    "not-sealed": value,
    "partially-sealed": value,
    sealed: value,
    "notably-sealed": value,
    "extremely-sealed": value,
  });
const ByTightness = <S extends Schema.Top>(value: S) =>
  Schema.Struct({
    tight: value,
    "semi-tight": value,
    average: value,
    "semi-loose": value,
    loose: value,
  });

const Sun = {
  peakSun: Numbers,
  averageLoad: ByShade(Schema.Finite),
  hourlyLoad: ByShade(Numbers),
};
const Facing = Schema.Struct({
  ...Sun,
  averageShadeLine: Numbers,
  hourlyShadeLine: Schema.Array(Numbers),
});

const Glass = Schema.Struct({
  sunLatitudes: Numbers,
  averageShadeLineLatitudes: Numbers,
  hourlyShadeLineLatitudes: Numbers,
  facings: Schema.Struct({
    north: Facing,
    northeast: Facing,
    east: Facing,
    southeast: Facing,
    south: Facing,
    southwest: Facing,
    west: Facing,
    northwest: Facing,
  }),
  horizontal: Schema.Struct(Sun),
  hourlyTemperatureShift: ByDailyRange(Numbers),
  shades: Schema.Array(
    Schema.Struct({
      panes: Schema.Finite,
      solarHeatGainCoefficient: Schema.Finite,
      blinds: Schema.Struct({ dark: Schema.Finite, medium: Schema.Finite, light: Schema.Finite }),
      rollerShade: Schema.Struct({
        dark: Schema.Finite,
        translucent: Schema.Finite,
        white: Schema.Finite,
      }),
      drapes: Schema.Struct({ high: Schema.Finite, average: Schema.Finite, low: Schema.Finite }),
    }),
  ),
});

const Wall = Schema.Struct({ sunlit: Schema.Finite, shaded: Schema.Finite });
const Deck = Schema.Struct({ dark: Curve, light: Curve, white: Curve });
const Soil = Schema.Struct({ heavyWet: Curve, mixed: Curve, lightDry: Curve });

const Opaque = Schema.Struct({
  doorDifference: Schema.Finite,
  openFloorDifference: Schema.Finite,
  wallDifference: Schema.Struct({
    A: Wall,
    B: Wall,
    C: Wall,
    D: Wall,
    E: Wall,
    F: Wall,
    G: Wall,
    H: Wall,
    I: Wall,
    J: Wall,
    K: Wall,
  }),
  atticDifference: Numbers,
  deckOnBeamsDifference: Deck,
  deckOnJoistsDifference: Deck,
  basementSlabUValue: Schema.Struct({ bare: Curve, insulated: Curve }),
  slabEdgeFactor: Schema.Struct({ vertical: Soil, under: Soil, both: Soil }),
});

const Space = Schema.Struct({
  winterAddF: Schema.Finite,
  summerAddF: ByDailyRange(Schema.Finite),
});
const Spaces = Schema.Struct({
  garage: Space,
  garageUnderRooms: Space,
  sunroomClear: Space,
  sunroomSelective: Space,
  encapsulatedAttic: Schema.Struct({ winter: Curve, summer: Curve }),
});

const AirChanges = Schema.Struct({ heating: ByTightness(Numbers), cooling: ByTightness(Numbers) });
const LeakageArea = Schema.Struct({
  stack: Numbers,
  wind: Schema.Array(Schema.Array(Schema.NullOr(Schema.Finite))),
});
const Air = Schema.Struct({
  floorAreaUpTo: Numbers,
  airChanges: Schema.Struct({
    oneStory: AirChanges,
    twoStory: AirChanges,
    fewExposures: AirChanges,
  }),
  fireplaceCfm: ByTightness(Schema.Finite),
  leakageArea: Schema.Struct({
    threeOrFourExposures: LeakageArea,
    oneOrTwoExposures: LeakageArea,
  }),
});

const DuctFactor = Schema.Struct({ base: Grid, insulation: Curve, leakage: ByLeakage(Numbers) });
const DuctTable = Schema.Struct({
  heating: DuctFactor,
  sensible: DuctFactor,
  latent: Schema.Struct({ base: Grid, leakage: ByLeakage(Schema.Finite) }),
  areas: Schema.NullOr(
    Schema.Struct({
      floorAreas: Numbers,
      supply: Numbers,
      return: Numbers,
      supplyShare: ByLeakage(Schema.Finite),
      returnShare: ByLeakage(Schema.Finite),
    }),
  ),
});

export const tablesSchema = Schema.Struct({
  glass: Glass,
  opaque: Opaque,
  spaces: Spaces,
  air: Air,
  ducts: Schema.Record(Schema.String, DuctTable),
});
export type Tables = Schema.Schema.Type<typeof tablesSchema>;
