import { z } from "zod";
import { expect, test } from "vite-plus/test";
import type { SettingTierRead } from "../tiered-setting.ts";
import {
  stateCellSchema,
  stateCells,
  type CellLayer,
  type SheetBinding,
  type SheetSlot,
  type StateCellData,
} from "./sheet.ts";
import { settingsSlot } from "./settings-slot.ts";
import { defineSettingOwners } from "../setting-owners.ts";

const flow = { kind: "number", unit: "cfm", min: 0 } as const;
type Read = { layers?: Record<string, CellLayer>; settings?: Record<string, SettingTierRead[]> };
const modelFrom = (read: Read, row: string | undefined) => read.layers?.[row ?? "route"];
const parameter: SheetBinding = {
  domain: flow,
  per: "subject",
  home: { at: "parameter", parameter: "Flow" },
  model: modelFrom,
};
const slot = (bindings: SheetSlot["bindings"], draft = true): SheetSlot =>
  draft ? { draft: true, bindings } : { bindings };
const at = "2026-12-11T00:00:00Z";
const staged = (value: unknown, by: "human" | "pea") => ({ edit: { value, by, at } });
const one = (cells: readonly StateCellData[], row?: string) => {
  const found = cells.find((c) => c.row === row);
  if (!found) throw Error(`no cell for ${row}`);
  // Every cell is wire data: it decodes under the schema and survives JSON.
  expect(stateCellSchema.parse(JSON.parse(JSON.stringify(found)))).toEqual(found);
  return found;
};

test("value, model, pending and source keep human and Pea apart", () => {
  const cells = stateCells(slot({ flow: parameter }), {
    rows: ["A", "B", "C"],
    work: { flow: { A: staged(500, "human"), B: staged(700, "pea") } },
    read: { layers: { A: { value: 400 }, B: { value: 700 }, C: { value: 300 } } } satisfies Read,
  });
  expect(one(cells, "A")).toMatchObject({
    value: 500,
    model: 400,
    pending: { by: "human", value: 500, at },
    source: "human",
  });
  expect(one(cells, "B")).toMatchObject({ value: 700, pending: { by: "pea" }, source: "pea" });
  expect(one(cells, "C")).toMatchObject({ value: 300, model: 300, pending: null, source: "model" });
});

test("drift splits model drift from staged-differs-from-model, with unknown on no evidence", () => {
  const cells = stateCells(slot({ flow: parameter }), {
    rows: ["differs", "agrees", "moved", "checked", "unread"],
    work: {
      flow: {
        differs: staged(500, "human"),
        agrees: staged(400, "pea"),
        unread: staged(1, "human"),
      },
    },
    read: {
      layers: {
        differs: { value: 400 },
        agrees: { value: 400 },
        moved: { value: 9, drift: true },
        checked: { value: 9, drift: false },
      },
    } satisfies Read,
  });
  expect(one(cells, "differs").drift).toEqual({
    modelDrift: "unknown",
    stagedDiffersFromModel: true,
  });
  expect(one(cells, "agrees").drift).toEqual({
    modelDrift: "unknown",
    stagedDiffersFromModel: false,
  });
  // The model moved beneath Pe's last write, while nothing is staged.
  expect(one(cells, "moved").drift).toEqual({ modelDrift: true, stagedDiffersFromModel: false });
  expect(one(cells, "checked").drift).toEqual({ modelDrift: false, stagedDiffersFromModel: false });
  // Staged, but no model layer was read: neither drift can be claimed.
  expect(one(cells, "unread").drift).toEqual({
    modelDrift: "unknown",
    stagedDiffersFromModel: "unknown",
  });
});

test("freshness follows the layer, the home, or never", () => {
  const local: SheetBinding = { domain: flow, per: "route", home: { at: "local" } };
  const cells = stateCells(slot({ flow: parameter, note: local }), {
    rows: ["stale", "plain", "absent"],
    work: null,
    read: {
      layers: { stale: { value: 1, freshness: "stale" }, plain: { value: 2 } },
    } satisfies Read,
  });
  const flowCells = cells.filter((c) => c.binding === "flow");
  expect(one(flowCells, "stale").freshness).toBe("stale");
  expect(one(flowCells, "plain").freshness).toBe("fresh");
  expect(one(flowCells, "absent")).toMatchObject({ freshness: "never", value: null, model: null });
  const note = one(cells.filter((c) => c.binding === "note"));
  expect(note).toMatchObject({
    freshness: "fresh",
    drift: { modelDrift: false, stagedDiffersFromModel: false },
  });
});

test("home and domain travel as data, never as callbacks or zod schemas", () => {
  const mode: SheetBinding = {
    domain: { kind: "enum", shape: z.enum(["auto", "manual"]), choices: () => [] },
    per: "route",
    home: { at: "store", store: "fans.mode" },
    default: "auto",
  };
  const [cell] = stateCells(slot({ mode }), { rows: [], work: null });
  expect(cell).toBeDefined();
  expect(one([cell!])).toMatchObject({
    binding: "mode",
    home: { at: "store", store: "fans.mode" },
    domain: { kind: "enum", shape: { enum: ["auto", "manual"] } },
    value: "auto",
    model: null,
    source: "default",
    freshness: "never",
  });
  expect(cell).not.toHaveProperty("row");
});

test("a setting cell is served by its tier and never stages in Work", () => {
  const tiers: SettingTierRead[] = [
    { tier: "project", home: "/p", sha256: "a".repeat(64), document: { flow: 12 } },
  ] as unknown as SettingTierRead[];
  const setting: SheetBinding = {
    domain: flow,
    per: "route",
    home: { at: "setting", owner: "fans", path: ["flow"], tiers: ["project"] },
    model: () => ({ value: 12, source: "project", ref: "/p" }),
  };
  const [cell] = stateCells(slot({ setting }), {
    rows: [],
    work: { setting: staged(99, "pea") },
    read: { settings: { fans: tiers } } satisfies Read,
  });
  expect(one([cell!])).toMatchObject({
    value: 12,
    pending: null,
    source: "project",
    freshness: "fresh",
    drift: { modelDrift: false, stagedDiffersFromModel: false },
  });
  const [unread] = stateCells(slot({ setting }), { rows: [], work: null, read: {} });
  expect(unread?.freshness).toBe("never");
});

test("a layer that evaluated Work names its author, or says it does not know", () => {
  const carried = (by?: "human" | "pea"): SheetBinding => ({
    ...parameter,
    model: () => ({ value: 5, source: "work", ...(by ? { by } : {}) }),
  });
  const cellOf = (b: SheetBinding) =>
    stateCells(slot({ b }), { rows: ["A"], work: null, read: {} })[0]!;
  expect(one([cellOf(carried("pea"))], "A").source).toBe("pea");
  expect(one([cellOf(carried())], "A").source).toBe("unknown");
});

test("only a draft cell stages; a staged null is a value, and rows come from the binding when it has them", () => {
  const ownRows: SheetBinding = {
    ...parameter,
    rows: (read: Read) => Object.keys(read.layers ?? {}),
  };
  const cells = stateCells(slot({ flow: ownRows }), {
    rows: ["ignored"],
    work: { flow: { X: staged(null, "human") } },
    read: { layers: { X: { value: 3 } } } satisfies Read,
  });
  expect(cells.map((c) => c.row)).toEqual(["X"]);
  expect(one(cells, "X")).toMatchObject({
    value: null,
    pending: { by: "human", value: null },
    drift: { stagedDiffersFromModel: true },
  });
  // A raw (non-draft) Work value names no author, so it is not drawn as staged.
  const raw = stateCells(slot({ flow: parameter }, false), {
    rows: ["A"],
    work: { flow: { A: 9 } },
    read: { layers: { A: { value: 3 } } } satisfies Read,
  });
  expect(one(raw, "A")).toMatchObject({ value: 3, pending: null, source: "model" });
});

test("stateCells is pure: same inputs, same cells", () => {
  const input = {
    rows: ["A"],
    work: { flow: { A: staged(1, "pea") } },
    read: { layers: { A: { value: 2 } } } satisfies Read,
  };
  const s = slot({ flow: parameter });
  expect(stateCells(s, input)).toEqual(stateCells(s, input));
  expect(input.work.flow.A.edit.value).toBe(1);
});

test("a held edit without a valid author is not pending, and a missing stamp is null", () => {
  const cells = stateCells(slot({ flow: parameter }), {
    rows: ["anon", "stranger", "unstamped"],
    work: {
      flow: {
        anon: { edit: { value: 5 } },
        stranger: { edit: { value: 6, by: "robot", at } },
        unstamped: { edit: { value: 7, by: "pea" } },
      },
    },
    read: {
      layers: { anon: { value: 1 }, stranger: { value: 2 }, unstamped: { value: 3 } },
    } satisfies Read,
  });
  expect(one(cells, "anon")).toMatchObject({ value: 1, pending: null, source: "model" });
  expect(one(cells, "stranger")).toMatchObject({ value: 2, pending: null, source: "model" });
  expect(one(cells, "unstamped")).toMatchObject({
    value: 7,
    pending: { by: "pea", value: 7, at: null },
    source: "pea",
  });
  // A Work document that is not an object at some address holds no edit.
  const scalar = stateCells(slot({ flow: parameter }), { rows: ["A"], work: { flow: 4 } });
  expect(one(scalar, "A")).toMatchObject({ pending: null });
});

test("staged-differs is structural, unknown on a valueless layer, and unread tiers do not claim drift", () => {
  const cells = stateCells(slot({ flow: parameter }), {
    rows: ["reordered", "refused", "nullModel"],
    work: {
      flow: {
        reordered: staged({ a: 1, b: { c: 2, d: 3 } }, "human"),
        refused: staged(5, "pea"),
        nullModel: staged({}, "pea"),
      },
    },
    read: {
      layers: {
        reordered: { value: { b: { d: 3, c: 2 }, a: 1 } },
        refused: { value: undefined, refusal: "no flow parameter" },
        nullModel: { value: null },
      },
    } satisfies Read,
  });
  expect(one(cells, "reordered").drift.stagedDiffersFromModel).toBe(false);
  expect(one(cells, "refused").drift.stagedDiffersFromModel).toBe("unknown");
  // An empty object is not the model's null.
  expect(one(cells, "nullModel").drift.stagedDiffersFromModel).toBe(true);

  const setting: SheetBinding = {
    domain: flow,
    per: "route",
    home: { at: "setting", owner: "fans", path: ["flow"], tiers: ["project"] },
  };
  const [unread] = stateCells(slot({ setting }), { rows: [], work: null, read: {} });
  expect(one([unread!])).toMatchObject({
    freshness: "never",
    drift: { modelDrift: "unknown", stagedDiffersFromModel: false },
  });
  const tiers = [
    { tier: "project", home: "/p", sha256: "a".repeat(64), document: { flow: 12 } },
  ] as unknown as SettingTierRead[];
  const [read] = stateCells(slot({ setting }), {
    rows: [],
    work: null,
    read: { settings: { fans: tiers } } satisfies Read,
  });
  expect(one([read!]).drift.modelDrift).toBe(false);
});

test("source names the branch that produced the value", () => {
  const withDefault: SheetBinding = { ...parameter, default: 5 };
  const cells = stateCells(slot({ flow: withDefault, bare: parameter }), {
    rows: ["nullModel", "unread", "observed"],
    work: null,
    read: {
      layers: { nullModel: { value: null, source: "model" }, observed: { value: 8 } },
    } satisfies Read,
  });
  const flowCells = cells.filter((c) => c.binding === "flow");
  const bareCells = cells.filter((c) => c.binding === "bare");
  // The model read null, so the default wins and says so.
  expect(one(flowCells, "nullModel")).toMatchObject({ value: 5, model: null, source: "default" });
  expect(one(flowCells, "unread")).toMatchObject({ value: 5, source: "default" });
  expect(one(flowCells, "observed")).toMatchObject({ value: 8, source: "model" });
  // No default: an observed null is the model's; an unread cell has no source to name.
  expect(one(bareCells, "nullModel")).toMatchObject({ value: null, source: "model" });
  expect(one(bareCells, "unread")).toMatchObject({
    value: null,
    freshness: "never",
    source: "unknown",
  });
});

test("settingsSlot projects declared setting owners through stateCells", () => {
  const owners = defineSettingOwners({
    "setting.ducts.designFriction": {
      label: "Design friction",
      default: 0.08,
      domain: { kind: "number", unit: "in-wg/100ft", exclusiveMin: 0 },
      home: { at: "setting", owner: "ducts", path: ["designFriction"], tiers: ["project", "firm"] },
    },
  });
  const tiers: SettingTierRead[] = [
    {
      tier: "project",
      home: "/p",
      name: "Project",
      path: "/p/Settings/ducts.json",
      sha256: "a".repeat(64),
      json: { designFriction: 0.1 },
    },
  ];
  const [cell] = stateCells(settingsSlot(owners), {
    rows: [],
    work: null,
    read: { settings: { ducts: tiers } },
  });
  expect(one([cell!])).toMatchObject({
    binding: "setting.ducts.designFriction",
    value: 0.1,
    model: 0.1,
    pending: null,
    source: "project",
    freshness: "fresh",
    drift: { modelDrift: false, stagedDiffersFromModel: false },
  });
});
