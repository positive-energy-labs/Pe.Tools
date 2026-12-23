import { houseSchema } from "@pe/loads-contract/house";
import type { Load, SpaceLoad } from "@pe/loads-contract/report";
import { Schema } from "effect";
import { expect } from "vite-plus/test";

import { assemble } from "./assemble.ts";
import { itWithManualJ, readPrivate } from "./private-loads.fixture.ts";
import { rateHouse } from "./rate-house.ts";
import { tablesSchema } from "./tables.ts";

const Printed = Schema.Array(Schema.NullOr(Schema.Finite));
const PrintedHouse = Schema.Struct({
  house: houseSchema,
  system: Schema.Record(Schema.String, Printed),
  rooms: Schema.Array(Schema.Struct({ rooms: Schema.Array(Schema.String), printed: Printed })),
});

const PARTS = ["heatingBtuh", "sensibleBtuh", "latentBtuh"] as const;
const add = (loads: readonly Load[]) =>
  PARTS.map((part) => loads.reduce((sum, load) => sum + load[part], 0));

const loadsOf = (space: SpaceLoad, name: string) => {
  if (name === "subtotal" || name === "total") return add([space[name]]);
  return add(space.lines.filter((line) => line.component === name));
};

itWithManualJ.each(["smith", "vatilo", "victor", "walker", "cobb", "bell"])(
  "reproduces the printed loads of the %s house within 5% or 50 Btu/h",
  (name) => {
    const tables = Schema.decodeUnknownSync(tablesSchema)(readPrivate("tables.json"));
    const file = Schema.decodeUnknownSync(PrintedHouse)(readPrivate(`printed/${name}.json`));
    const report = assemble(file.house, rateHouse(file.house, tables));
    const rows = [
      ...Object.entries(file.system).map(
        ([row, printed]) => [row, printed, loadsOf(report.systems[0]!, row)] as const,
      ),
      ...file.rooms.map(({ rooms, printed }) => {
        const spaces = report.rooms.filter(({ id }) => rooms.includes(id));
        return [rooms.join(" + "), printed, add(spaces.map(({ total }) => total))] as const;
      }),
    ];
    const misses = rows.flatMap(([row, printed, ours]) =>
      printed.flatMap((value, part) =>
        value === null || Math.abs(ours[part]! - value) <= Math.max(50, 0.05 * value)
          ? []
          : [`${row} ${PARTS[part]}: ours ${ours[part]!.toFixed(0)}, printed ${value}`],
      ),
    );
    expect(misses).toEqual([]);
  },
);
