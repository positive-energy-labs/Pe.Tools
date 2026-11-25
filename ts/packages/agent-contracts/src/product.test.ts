import { z } from "zod";
import { expect, test } from "vite-plus/test";
import { contract } from "./handle.ts";
import {
  cell,
  familyParameter,
  homeFile,
  landings,
  product,
  productWrites,
  sheetCells,
} from "./product.ts";
import { workWriteCommands } from "./write-intent.ts";

const rows = contract("probe.rows", {
  input: z.object({ level: z.string() }),
  data: z.object({ rows: z.array(z.string()) }),
  uses: [],
});
const number = { kind: "number" } as const;
const command = {
  says: "",
  input: z.object({}),
  needs: "nothing",
  effect: "query",
  dirties: [],
  native: [],
} as const;
const directory = {
  aliases: [],
  exposure: "Main",
  group: "Proof",
  icon: "Wind",
  label: "Tiny",
  listed: false,
  runtimeNeed: "Nothing",
  satellites: [],
  summary: "A one pane route",
  surfaces: { pwa: "full", tray: false, web: "full" },
} as const;
const tiny = product({
  id: "tiny",
  says: "Tiny",
  homes: {
    flow: familyParameter("flow"),
    standards: homeFile("tiny", ["firm"], { "criteria.velocity": ["criteria", "supply"] }),
  },
  cells: {
    cfm: cell(number, "subject", { label: "Flow", default: 0 }),
    "criteria.velocity": cell(number, "route"),
    note: cell(number, "name"),
  },
  readings: { rows: { handle: rows, sources: [] } },
  commands: {
    "tiny.write": { ...command, writes: { flow: ["cfm"] } },
  },
  routes: {
    tiny: {
      name: "Tiny",
      directory,
      fields: {},
      core: ["rows", (page: { level: string }) => ({ level: page.level })],
      reads: { list: "rows" },
      panes: ["list"],
    },
  },
  preflights: [],
});
// It uses a home of `tiny` beside one of its own.
const user = product({
  id: "user",
  says: "User",
  homes: { standards: tiny.homes.standards, drop: familyParameter("drop") },
  cells: { loss: cell(number, "subject") },
  readings: {},
  commands: workWriteCommands("user", "user.write", { ...command, writes: { drop: ["loss"] } }),
  routes: {},
  preflights: [],
});

test("a home keeps the one product that declared it", () => {
  expect(tiny.homes.standards.owner).toBe("tiny");
  expect(user.homes.standards.owner).toBe("tiny");
  expect(user.homes.drop.owner).toBe("user");
  expect(user.work.settingsOwners).toEqual(["tiny"]);
  expect(tiny.work.settingsOwners).toEqual([]);
});

test("a plan writes to no home", () => {
  expect(productWrites(user)["user.write"]).toEqual({ drop: ["loss"] });
  expect(productWrites(user)["user.write.preview"]).toEqual({});
});

test("a cell's sheet placement follows from the home a command lands it in", () => {
  expect(landings(tiny)).toEqual({ cfm: "flow", "criteria.velocity": "standards" });
  expect(productWrites(tiny)["settings.tiers.write"]).toEqual({ standards: ["criteria.velocity"] });
  expect(tiny.settingOwners.tiny.at(["criteria", "supply"])?.name).toBe("criteria.velocity");
  const cells = sheetCells(tiny);
  expect(cells.cfm).toMatchObject({
    home: { at: "parameter", parameter: "flow" },
    per: "subject",
    label: "Flow",
    default: 0,
  });
  expect(cells["criteria.velocity"]?.home).toEqual({
    at: "setting",
    owner: "tiny",
    path: ["criteria", "supply"],
    tiers: ["firm"],
  });
  // No command lands it, so it stays in Work.
  expect(cells.note?.home).toEqual({ at: "local" });
});

test("a route's readings are built from the declared readings, and its key from the record key", () => {
  const route = tiny.routes.tiny;
  expect(route.key).toBe("tiny");
  expect(route.core.key).toBe("probe.rows");
  expect(route.core.args({ level: "L1" })).toEqual({ level: "L1" });
  expect(route.reads.list.args()).toEqual({});
});
