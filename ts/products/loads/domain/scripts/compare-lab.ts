import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

import { houseSchema } from "@pe/loads-contract/house";
import type { LoadLine, SpaceLoad } from "@pe/loads-contract/report";
import { Schema } from "effect";

import { type Factors, assemble } from "../src/assemble.ts";
import { checkHouse } from "../src/check-house.ts";
import { rateHouse } from "../src/rate-house.ts";
import { tablesSchema } from "../src/tables.ts";

const Loads = Schema.Record(Schema.String, Schema.NullOr(Schema.Finite));
const Space = Schema.Struct({
  heating: Loads,
  coolingSensible: Loads,
  coolingLatent: Loads,
  glassByHour: Schema.Array(Schema.Finite),
});
const Rated = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  heatingHtm: Schema.Finite,
  coolingHtm: Schema.Finite,
});
const Lab = Schema.Struct({
  design: Schema.Struct({
    airflow: Schema.Struct({
      infiltrationHeating: Schema.Finite,
      infiltrationCooling: Schema.Finite,
    }),
  }),
  block: Space,
  rooms: Schema.Array(Schema.Struct({ id: Schema.String, ...Space.fields })),
  surfaces: Schema.Array(Rated),
});
type LabSpace = Schema.Schema.Type<typeof Space>;

const GROUPS: Record<string, readonly LoadLine["component"][]> = {
  ducts: ["ducts"],
  glass: ["windows", "skylights", "glass-excursion"],
  doors: ["doors"],
  walls: ["above-grade-walls", "partition-walls", "below-grade-walls"],
  overhead: ["ceilings"],
  underfoot: ["floors"],
  infiltration: ["infiltration"],
  ventilation: ["ventilation"],
  internalGains: ["occupants", "appliances"],
  blowerHeat: ["blower"],
  piping: ["piping"],
};
const LAB_GROUPS: Record<string, readonly string[]> = {
  glass: ["windows", "skylights", "aedExcursion"],
  overhead: ["ceilings", "roofs"],
  underfoot: ["floors", "slabs"],
};
const PARTS = [
  ["heating", "heatingBtuh"],
  ["coolingSensible", "sensibleBtuh"],
  ["coolingLatent", "latentBtuh"],
] as const;

const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);

const [houses, labFolder, tablesFile] = process.argv.slice(2);
if (!houses || !labFolder)
  throw new Error(
    "usage: compare-lab.ts <houses folder> <lab folder> [tables file, to use our rates]",
  );
const tables = tablesFile
  ? Schema.decodeUnknownSync(tablesSchema)(JSON.parse(readFileSync(tablesFile, "utf8")))
  : null;
const allowed = (theirs: number) => (tables ? Math.max(50, 0.05 * Math.abs(theirs)) : 0.01);
let compared = 0;
let failed = 0;

for (const file of readdirSync(houses).sort()) {
  const read = (folder: string): unknown => JSON.parse(readFileSync(join(folder, file), "utf8"));
  const { house } = Schema.decodeUnknownSync(Schema.Struct({ house: houseSchema }))(read(houses));
  const lab = Schema.decodeUnknownSync(Lab)(read(labFolder));
  const problems = checkHouse(house);
  const isBuried = (row: { readonly kind: string }) => row.kind === "below_grade_walls";
  const rates = new Map(lab.surfaces.filter((r) => !isBuried(r)).map((row) => [row.id, row]));
  const buried = new Map(lab.surfaces.filter(isBuried).map((row) => [row.id, row]));
  const surfaces = new Map(house.surfaces.map((surface) => [surface.id, surface]));
  const labRooms = new Map(lab.rooms.map((room) => [room.id, room]));
  const labId = (id: string) => id.split("@")[0]!;
  const rate = (id: string, from = rates) => {
    const row = from.get(labId(id));
    return { heating: row?.heatingHtm ?? 0, cooling: row?.coolingHtm ?? 0, trace: [] };
  };
  const roomOf = (surfaceId: string) => surfaces.get(surfaceId)!.roomId;
  const curveOf = (roomId: string) => labRooms.get(roomId)?.glassByHour ?? lab.block.glassByHour;
  const glassOf = (roomId: string) =>
    total(
      house.openings
        .filter((o) => o.kind !== "door" && roomOf(o.surfaceId) === roomId)
        .map((o) => o.areaSquareFeet * rate(o.id).cooling),
    );
  const subtotal = (loads: LabSpace["heating"], apart: readonly string[]) =>
    total(Object.entries(loads).flatMap(([k, v]) => (apart.includes(k) || v === null ? [] : [v])));
  const systemOnly = ["total", "ducts", "ventilation", "piping", "blowerHeat"];
  const { heating, coolingSensible, coolingLatent } = lab.block;
  const ductSensible = coolingSensible["ducts"]! / subtotal(coolingSensible, systemOnly);
  const labFactors: Factors = {
    surfaces: new Map(house.surfaces.map(({ id }) => [id, rate(id)])),
    buriedWalls: new Map([...buried.keys()].map((id) => [id, rate(id, buried)])),
    openings: new Map(
      house.openings.map((opening) => {
        const own = rate(opening.id);
        const roomId = roomOf(opening.surfaceId);
        const hourlyCooling = curveOf(roomId).map((hour) => (hour / glassOf(roomId)) * own.cooling);
        return [opening.id, { ...own, hourlyCooling }];
      }),
    ),
    infiltration: {
      heatingCfm: lab.design.airflow.infiltrationHeating,
      coolingCfm: lab.design.airflow.infiltrationCooling,
    },
    ducts: new Map([
      [
        "system",
        {
          heating: heating["ducts"]! / subtotal(heating, systemOnly),
          sensible: ductSensible,
          latentBtuh: coolingLatent["ducts"]!,
        },
      ],
    ]),
  };
  const alreadyAdjusted = house.ventilation.map((unit) => ({
    ...unit,
    exhaustCfm: unit.supply.kind === "return-duct" ? unit.supply.cfm : 0,
  }));
  const factors = tables ? rateHouse(house, tables) : labFactors;
  const report = assemble(tables ? house : { ...house, ventilation: alreadyAdjusted }, factors);

  const beforeDucts = (space: SpaceLoad) =>
    space.subtotal.sensibleBtuh +
    total(space.lines.filter((l) => l.component === "glass-excursion").map((l) => l.sensibleBtuh));
  const sensibleDuctsByLabRule = (space: SpaceLoad) => {
    const system = report.systems[0]!;
    const whole = factors.ducts.get("system")!.sensible * beforeDucts(system);
    return space === system
      ? whole
      : (whole * beforeDucts(space)) / total(report.rooms.map(beforeDucts));
  };

  const differences: string[] = [];
  const compare = (name: string, ours: SpaceLoad, theirs: LabSpace) => {
    for (const [part, field] of PARTS) {
      for (const [group, components] of Object.entries(GROUPS)) {
        const values = (LAB_GROUPS[group] ?? [group]).map((key) => theirs[part][key]);
        const known = values.filter((value) => value !== null && value !== undefined);
        if (known.length === 0) continue;
        const formHasNoRoomLatent =
          part === "coolingLatent" && group === "ducts" && ours !== report.systems[0];
        if (formHasNoRoomLatent) continue;
        const labSharesDucts = part === "coolingSensible" && group === "ducts";
        const mine = labSharesDucts
          ? sensibleDuctsByLabRule(ours)
          : total(ours.lines.filter((l) => components.includes(l.component)).map((l) => l[field]));
        if (mine === 0 && total(known) === 0) continue;
        compared++;
        if (Math.abs(mine - total(known)) > allowed(total(known)))
          differences.push(
            `  ${name} ${part} ${group}: ours ${mine.toFixed(1)}, lab ${total(known).toFixed(1)}`,
          );
      }
    }
  };
  compare("block", report.systems[0]!, lab.block);
  for (const room of report.rooms) {
    const theirs = labRooms.get(room.id);
    if (theirs) compare(room.id, room, theirs);
  }
  failed += differences.length;
  const unrated = [...house.surfaces, ...house.openings].filter(
    ({ id }) => !rates.has(labId(id)) && !buried.has(labId(id)),
  );
  console.log(`${basename(file, ".json")}: ${differences.length} differences`);
  for (const problem of problems) console.log(`  problem ${JSON.stringify(problem)}`);
  for (const { id } of unrated) console.log(`  no lab rate for ${id}`);
  for (const difference of differences) console.log(difference);
}
console.log(
  `${compared} non-zero loads compared, ${failed} differ by more than ${tables ? "5% and 50" : "0.01"} Btu/h`,
);
