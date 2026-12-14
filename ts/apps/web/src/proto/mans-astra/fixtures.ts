// Project excerpts from seeds.ps1, ADMIN, F-O-M and DSB. Revit and missing allocations are illustrative.
export type Load = {
  area: number;
  sens: number;
  lat: number;
  net: number;
  heat: number;
  cfm: number;
};
export type Rating = {
  model: string;
  sens: number;
  net: number;
  heat: number;
  fan: number;
  nominal: number;
  origin: string;
};
export type Adjust = Partial<
  Pick<Load, "sens" | "net" | "heat"> & { db: number; wb: number; odt: number; winter: number }
>;
export type Exception = { values: Adjust; reason: string; stale?: boolean };
export type Unit = {
  tag: string;
  name: string;
  parent: string;
  qty: number;
  people: number;
  load: Load;
  rating: Rating;
  override?: Exception;
  estimate?: boolean;
  manual?: boolean;
  original: string;
};
export type Room = {
  id: string;
  zone: string;
  system: string;
  load: Load;
  supply: number;
  ret: number;
  transfer: number;
  oa: number;
  exhaust: number;
  estimate: boolean;
};
export function load(area = 0, sens = 0, lat = 0, net = 0, heat = 0, cfm = 0): Load {
  return { area, sens, lat, net, heat, cfm };
}
function rating(
  model: string,
  sens: number,
  net: number,
  heat: number,
  fan = 0,
  nominal = 0,
  origin = "Submittal",
): Rating {
  return { model, sens, net, heat, fan, nominal, origin };
}
export const coils = [
  rating("MSVT18", 17979, 26171, 17760, 600, 0, "Loop table"),
  rating("MSVT24", 23736, 34531, 20700, 800, 0, "Loop table"),
  rating("MSVT36", 33322, 46520, 32710, 1200, 0, "Loop table"),
  rating("DVWHSA024A07000810RV2", 13700, 14030, 12700, 700),
  rating("DHWHSA036A06000820RV1", 12900, 14200, 14700, 1000),
  rating("HWHDA036212000.500800RB2", 27700, 37900, 36624, 1200),
  rating("BABC.05509522/BT", 9248, 9248, 17860, 583),
];
export const pumps = [rating("NDW180", 0, 155169, 125354)];
export const boilers = [rating("WHB285", 0, 0, 264000), rating("WHB399", 0, 0, 377000)];
const wine = [
  rating("DS050", 0, 6458, 0, 410),
  rating("DS051", 0, 6458, 0, 411),
  rating("D024", 0, 3760, 0, 244),
  rating("D025", 0, 3760, 0, 245),
];
const heaters = [
  rating("Hot Dawg HHD45S01", 0, 0, 28400, 710),
  rating("Hot Dawg HHD45S02", 0, 0, 28400, 710),
];
function unit(
  tag: string,
  name: string,
  rating: Rating,
  load: Load,
  parent = "",
  people = 0,
  qty = 1,
  override?: Exception,
): Unit {
  return { tag, name, rating, load, parent, people, qty, override, original: rating.model };
}
const indoor = [
  rating("PVA-A36AA7", 26151.5, 29763.9, 24628.9, 1125, 36000, "DSB · high"),
  rating("PVA-A42AA7", 31718.9, 33587.3, 29632.4, 1485, 42000, "DSB · high"),
  rating("SVZ-KP24NA", 16950.5, 18408, 24989.2, 735, 24000, "DSB · high"),
  rating("SVZ-KP12NA", 10173.1, 10173.1, 14993.5, 448, 12000, "DSB · high"),
  rating("SVZ-KP18NA", 14594.3, 15259.7, 20629.2, 675, 18000, "DSB · high"),
  rating("PEAD-A09AA9", 7629.9, 7629.9, 9550.5, 353, 9000, "DSB · high"),
  rating("PVA-A30AA7", 21031.3, 25270.9, 31304.8, 875, 30000, "DSB · high"),
  rating("MSZ-GS12NA-U1", 9170, 10795, 8473.2, 390, 12000, "DSB · high"),
];
const outdoor = [
  rating("PUZ-A36NKA7", 0, 29763.9339428121, 24628.9406835766, 0, 36000, "DSB · corrected"),
  rating("PUZ-A42NKA7", 0, 33587.3202172996, 29632.3715549886, 0, 42000, "DSB · corrected"),
  rating("MXZ-SM60NAM2-U1", 0, 54341.6501990518, 48304.5246216736, 0, 60000, "DSB · corrected"),
  rating("MXZ-SM36NAM2-U1", 0, 33545.7444837409, 30179.6999096749, 0, 36000, "DSB · corrected"),
  rating("PUZ-HA30NHA5", 0, 25270.8857965315, 31304.7931772712, 0, 30000, "DSB · corrected"),
  rating("MUZ-GS12NA-U1", 0, 10794.962042823, 8473.20552527757, 0, 12000, "DSB · corrected"),
];
const osuri = [
  unit("IU-1", "Living Areas", indoor[0], load(1637, 20829, 1891, 22720, 19318, 1125), "OU-1"),
  unit("IU-2", "Family Suites", indoor[1], load(1702, 23855, 2103, 25958, 17862, 1485), "OU-2"),
  unit(
    "IU-3A",
    "Primary Suite",
    indoor[2],
    load(841, 12061, 1668, 13729, 9243, 735),
    "OU-3",
    0,
    1,
    { values: { db: 70, wb: 59 }, reason: "Primary suite · DSB design point" },
  ),
  unit("IU-3B", "Office", indoor[3], load(798, 8370, 718, 9088, 9709, 448), "OU-3"),
  unit("IU-4A", "Gym Suite", indoor[4], load(904, 10027, 1452, 11479, 14480, 675), "OU-4"),
  unit("IU-4B", "Shop", indoor[5], load(372, 2914, 212, 3126, 6026, 353), "OU-4"),
  unit("IU-5", "Guest Suites", indoor[6], load(1322, 15905, 2901, 18805, 22589, 875), "OU-5"),
  unit("IU-6", "A/V Room", indoor[7], load(20, 4165, 11, 4176, 234, 381), "OU-6"),
  ...outdoor.map((r, i) => unit("OU-" + (i + 1), "Outdoor unit " + (i + 1), r, load())),
];
const chaddsLoads: Record<string, [string, Load]> = {
  "FC-4": ["Golf Sim", load(1485, 2343, 1667, 4010, 7605, 600)],
  "FC-7": ["Tasting/Lounge/Bar", load(2059, 3321, 3097, 6419, 10805, 600)],
  "FC-10": ["Theater", load(1176, 3479, 2648, 6127, 12162, 600)],
  "FC-15": ["Xbox/Hall", load(1157, 1855, 1518, 3373, 5291, 600)],
  "FC-1": ["Primary Bedroom", load(829, 11795, 2288, 14083, 10070, 700)],
  "FC-2": ["Primary Bath/Closet", load(1609, 14613, 2528, 17141, 13181, 800)],
  "FC-5": ["Den", load(605, 6168, 1520, 7688, 6843, 600)],
  "FC-3": ["Public Spaces", load(3222, 18215, 5411, 23625, 25195, 1200)],
  "FC-9": ["Kathys Office", load(939, 13410, 1454, 14864, 9318, 600)],
  "FC-11": ["Kitchen & Breakfast", load(1866, 25660, 5275, 30935, 16480, 1200)],
  "FC-16": ["Side Entry & Mudroom", load(1496, 7472, 3049, 10521, 13037, 600)],
  "FC-22": ["Break Room", load(883, 8037, 1822, 9859, 15537, 583)],
  "FC-6": ["Entry Hall", load(0, 5838, 1566, 7404, 9288, 600)],
  "FC-8": ["Great Room W", load(0, 10535, 1289, 11824, 7388, 600)],
  "FC-12": ["Family Room", load(0, 10068, 1502, 11570, 9246, 600)],
};
const indices = [
  3, 1, 2, 0, 0, 0, 0, 0, 0, 0, 2, 0, 5, 0, 0, 0, 2, 1, 6, 0, 0, 6, 2, 6, 0, 2, 0, 1, 0, 0, 4, 0, 0,
  0, 0, 0,
];
const people: Record<string, number> = {
  "FC-3": 16,
  "FC-4": 12,
  "FC-5": 6,
  "FC-7": 26,
  "FC-8": 8,
  "FC-10": 12,
  "FC-11": 13,
  "FC-12": 7,
  "FC-13": 8,
  "FC-15": 6,
  "FC-17": 9,
  "FC-22": 5,
  "FC-23": 7,
  "FC-28": 8,
  "FC-29": 10,
  "FC-33": 25,
};
export const sum = <T>(rows: T[], read: (row: T) => number) =>
  rows.reduce((s, r) => s + read(r), 0);
export const aggregate = (loads: Load[]) =>
  load(
    ...(["area", "sens", "lat", "net", "heat", "cfm"] as const).map((key) =>
      sum(loads, (l) => l[key]),
    ),
  );
// Only 15 loads appear in the summary. Distribute the unpublished remainder by fan size,
// keeping the independent building readings and every published value intact.
const building = load(51598, 396690, 96958, 493649, 484019, 29261);
const known = aggregate(Object.values(chaddsLoads).map(([, l]) => l));
const missing = indices.map((n, i) => (chaddsLoads["FC-" + (i + 1)] ? 0 : coils[n].fan));
const weight = sum(missing, (n) => n);
const fc = indices.map((m, i) => {
  const tag = "FC-" + (i + 1);
  const before = sum(missing.slice(0, i), (n) => n);
  const fraction = (k: keyof Load) => {
    const per = (building[k] - known[k]) / weight;
    return Math.round(per * (before + missing[i])) - Math.round(per * before);
  };
  const [name, reading] = chaddsLoads[tag] ?? [
    i === 30 ? "Gym" : "Fan coil " + (i + 1),
    load(
      fraction("area"),
      fraction("sens"),
      fraction("lat"),
      fraction("net"),
      fraction("heat"),
      fraction("cfm"),
    ),
  ];
  const override =
    i === 0
      ? { values: { db: 64, wb: 54.8 }, reason: "Primary suite setpoint" }
      : i === 30
        ? { values: { db: 66 }, reason: "Gym cooling setpoint" }
        : undefined;
  return {
    ...unit(tag, name, coils[m], reading, "WWHP-1-4", people[tag], 1, override),
    estimate: !!missing[i],
  };
});
const chadds = [
  unit("WWHP-1-4", "Water-to-water plant", pumps[0], load(), "", 0, 4),
  unit("B-1-2", "Snowmelt", boilers[0], load(), "", 0, 2, {
    values: { heat: 1231778 },
    reason: "Snowmelt peak · separate calculation",
  }),
  ...fc,
  ...wine.map((r, i) =>
    unit("WS-" + (i + 1), "Wine " + ["003", "004", "253", "254"][i], r, load(), "", 0, 1, {
      values: { odt: 80, net: i < 2 ? 4906 : 1895 },
      reason: "Wine room · 80°F source · N+1",
    }),
  ),
  ...["UH-1", "UH-2-4", "UH-5"].map((t, i) =>
    unit(
      t,
      ["Basement Mechanical West", "Garage", "Security"][i],
      heaters[Number(i === 2)],
      load(0, 0, 0, 0, [10324, 23611, 6224][i]),
      "",
      0,
      i === 1 ? 3 : 1,
      { values: { winter: 65 }, reason: "Heater design setpoint" },
    ),
  ),
];
export const catalog = (u: Unit) =>
  ({ FC: coils, IU: indoor, OU: outdoor, WWHP: pumps, B: boilers, WS: wine, UH: heaters })[
    u.tag.split("-")[0]
  ]!;
const samples: Record<string, [string, Load][]> = {
  "IU-1": [
    ["17-Entry To Living", load(89, 4287, 153, 4440, 3407, 239)],
    ["23-Main Living", load(743, 5991, 355, 6346, 7757, 333)],
    ["24-Main Kitchen & Dining", load(503, 7972, 836, 8808, 5488, 444)],
    ["25-Pantry And Mech Room", load(105, 174, 0, 174, 137, 10)],
    ["26-Upper Stair", load(197, 1790, 119, 1909, 1487, 100)],
  ],
  "IU-4B": [["16-Shop", load(372, 2914, 212, 3126, 6026, 353)]],
  "FC-4": [["1-Golf Sim 005", load(1485, 1769, 388, 2157, 5765, 600)]],
};
function rooms(u: Unit): Room[] {
  const { tag, load: l } = u;
  const names =
    tag === "FC-3"
      ? ["Great Room East", "Gallery", "Dining", "Corridor"]
      : tag === "IU-3A"
        ? ["Primary Bedroom", "Dressing", "Primary Bath"]
        : l.area > 500
          ? [u.name, "Hall · " + tag]
          : [u.name];
  const split = names.map((name, i): [string, Load] => [
    name,
    load(
      ...[l.area, l.sens, l.lat, l.net, l.heat, l.cfm].map(
        (n) => Math.round((n * (i + 1)) / names.length) - Math.round((n * i) / names.length),
      ),
    ),
  ]);
  return (samples[tag] ?? split).map(([id, reading], i) => {
    const supply = Math.max(0, Math.round(reading.cfm / 5) * 5 + [-15, 5, -10, 0, 0][i]);
    const oa = i === 1 ? 20 : 0,
      exhaust = i === 2 ? 30 : 0;
    return {
      id,
      system: tag,
      zone: i === 3 && tag === "IU-1" ? "IU-2" : i === 2 && tag === "FC-3" ? "FC-2" : tag,
      load: reading,
      supply,
      ret: Math.max(0, supply - (i === 0 ? 15 : 0)),
      oa,
      exhaust,
      transfer: 0,
      estimate: !samples[tag],
    };
  });
}
export const isZone = (u: Unit) => !!u.parent;
export const scopeOf = (u: Unit) =>
  u.tag === "FC-1" || u.tag === "IU-3A"
    ? "Primary Suite"
    : u.tag === "IU-6"
      ? "A/V Closet"
      : "Main House";
export function seed(austin: boolean) {
  const units: Unit[] = austin ? osuri : chadds;
  return {
    units,
    rooms: units.filter(isZone).flatMap(rooms),
    austin,
    tag: austin ? "IU-3A" : "FC-3",
    zone: austin ? "IU-1" : "FC-3",
    scope: "Main House",
    station: austin ? "Austin, TX" : "Avondale 2 N, PA",
    climate: austin ? "2A" : "4A",
    db: austin ? 74 : 70,
    wb: austin ? 61.6 : 58.3,
    odt: austin ? 100.3 : 88.9,
    heatDb: austin ? 26.6 : 9.4,
    heatWb: austin ? 21.8 : null,
    winter: 70,
    scopes: [
      {
        name: "Main House",
        area: austin ? 8600 : 12500,
        volume: austin ? 84747 : 3550984,
        ach: 3,
        beds: austin ? 4 : 6,
      },
      {
        name: "Primary Suite",
        area: austin ? 841 : 1100,
        volume: austin ? 0 : 9119,
        ach: 3,
        beds: 1,
      },
      { name: "A/V Closet", area: austin ? 20 : 0, volume: 0, ach: 0, beds: 0 },
    ],
    ventArea: austin ? 7605 : 12500,
    ventBeds: 6,
    occupants: austin ? 6 : 7,
    delivered: austin ? 360 : 430,
    ventMode: "Balanced ERV",
    latent: austin ? 856 : 2558,
    sauna: 6,
    maxTemp: 90,
    closetCfm: 200,
    avHeat: 4200,
    solveCfm: false,
    barArea: 864,
    barPeople: 25,
    ez: 1,
    barFlow: 350,
    personRate: 7.5,
    areaRate: 0.18,
    history: [] as string[],
    revision: 1,
    partySens: 250,
    partyNet: 500,
    threshold: 1000,
    conversion: 3412,
    low: 0.95,
    high: 1.15,
  };
}
export type Project = ReturnType<typeof seed>;
