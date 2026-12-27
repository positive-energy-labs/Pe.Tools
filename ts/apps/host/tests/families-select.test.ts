import { familyCellKey } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import {
  CATEGORY,
  EXHAUST,
  familiesHost,
  GRILLE,
  PATCHES,
  readFamilies,
  SUPPLY,
  TYPE,
} from "./families-model.ts";

const ALL = [EXHAUST, GRILLE, SUPPLY];
const source = (select?: object, schema: string | null = PATCHES) => ({
  path: "edit/pea.json",
  content: JSON.stringify({
    ...(schema && { $schema: schema }),
    ...(select && { select }),
    patch: { types: { [TYPE]: { Manufacturer: "Acme" } } },
  }),
});
const INACTIVE = {
  categories: [],
  includeNames: { Equaling: [], Containing: [], StartingWith: [] },
  excludeNames: { Equaling: [], Containing: [], StartingWith: [] },
  includeByCondition: { FieldName: "", FilterType: 0 },
  placedOnly: false,
};
const CRITERIA = {
  categories: [CATEGORY],
  includeNames: { Equaling: [SUPPLY] },
  excludeNames: { Containing: ["Grille"] },
  includeByCondition: { FieldName: "Drive of type", FilterType: 0 },
  placedOnly: true,
};

async function write(patch: {
  select?: object;
  familyNames?: string[];
  staged?: boolean;
  schema?: null;
}) {
  const world = await familiesHost();
  await readFamilies(world);
  if (patch.staged)
    await world.peaStages([{ path: ["patch", "edit"], value: { value: source(patch.select) } }]);
  const { familyNames } = patch;
  const asked = source(patch.select, patch.schema);
  const named = familyNames ? { sources: [{ source: asked, familyNames }] } : { source: asked };
  const request = patch.staged ? {} : named;
  const previewRef = crypto.randomUUID();
  const preview = await world.run("families.apply.preview", request, previewRef);
  const applied =
    preview.state === "succeeded"
      ? await world.run("families.apply", { ...request, previewRef })
      : { state: "not sent" };
  return {
    error: preview.error,
    applied: applied.state,
    planned: [...new Set(world.planned.flat())].sort(),
    written: world.applied.flatMap(({ families }) => families).sort(),
    changed: ALL.filter((name) => world.held[name]!.Manufacturer === "Acme"),
  };
}
const only = (...families: string[]) => ({
  error: "",
  applied: "succeeded",
  planned: families,
  written: families,
  changed: families,
});
const nothing = { applied: "not sent", written: [], changed: [] };

test.each([
  ["a staged patch", true],
  ["a source without familyNames", false],
])("%s plans and writes only the families in select.names", async (_, staged) => {
  expect(await write({ staged, select: { names: [SUPPLY] } })).toEqual(only(SUPPLY));
});

test.each([
  ["beside selectors that select nothing", { names: [SUPPLY], ...INACTIVE }],
  ["under a field name in another case", { Names: [SUPPLY] }],
  ["named twice", { names: [SUPPLY, SUPPLY] }],
])("select.names holds %s", async (_, select) => {
  expect(await write({ staged: true, select })).toEqual(only(SUPPLY));
});

test.each([
  ["no select", undefined],
  ["an empty select", {}],
  ["only selectors that select nothing", { names: [], ...INACTIVE }],
])("a patch with %s writes the whole scope", async (_, select) => {
  expect(await write({ staged: true, select })).toEqual(only(...ALL));
});

test.each(
  Object.entries(CRITERIA).flatMap(([criterion, value]) => [
    [criterion, "alone", { [criterion]: value }] as const,
    [criterion, "beside names", { names: [SUPPLY], [criterion]: value }] as const,
  ]),
)("a patch that selects by %s %s is refused by that name", async (criterion, _, select) => {
  const said = await write({ staged: true, select });
  expect(said).toMatchObject(nothing);
  expect(said.error).toContain(`select.${criterion}`);
  expect(said.error).toContain("select.names");
  expect(said.error).toContain("familyNames");
});

test.each([
  ["alone", ["Pump"]],
  ["beside a loaded one", [SUPPLY, "Pump"]],
])("a name outside the scope is refused %s", async (_, names) => {
  const said = await write({ staged: true, select: { names } });
  expect(said).toMatchObject(nothing);
  expect(said.error).toContain("Pump");
});

test.each([
  ["names holds an empty text", { names: [""] }],
  ["names holds a blank text", { names: [" "] }],
  ["includeNames.Equaling holds an empty text", { includeNames: { Equaling: [""] } }],
])("a list with one entry selects, whatever the entry: %s", async (_, select) => {
  const said = await write({ staged: true, select });
  expect(said).toMatchObject(nothing);
  expect(said.error).not.toBe("");
});

test.each([[["Supply Diffuser"]], [7]])("a misspelt selector is refused, %j", async (value) => {
  const said = await write({ staged: true, select: { nmaes: value } });
  expect(said).toMatchObject(nothing);
  expect(said.error).toContain("nmaes");
});

test("placedOnly as a number selects too, in a source without $schema", async () => {
  const said = await write({ select: { placedOnly: 1 }, schema: null });
  expect(said).toMatchObject(nothing);
  expect(said.error).toContain("select.placedOnly");
});

test("familyNames may narrow select.names", async () => {
  expect(await write({ select: { names: ALL }, familyNames: [SUPPLY] })).toEqual(only(SUPPLY));
});

test("familyNames that select.names leaves out are refused by name", async () => {
  const said = await write({ select: { names: [SUPPLY] }, familyNames: [GRILLE, SUPPLY] });
  expect(said).toMatchObject(nothing);
  expect(said.error).toContain(GRILLE);
  expect(said.error).not.toContain(SUPPLY);
});

test("familyNames answer for a patch that selects by category", async () => {
  expect(await write({ select: { categories: [CATEGORY] }, familyNames: [SUPPLY] })).toEqual(
    only(SUPPLY),
  );
});

test("a grid edit writes its own family", async () => {
  const world = await familiesHost();
  await readFamilies(world);
  await world.host.stage(
    "families",
    [SUPPLY, GRILLE].map((familyName) => ({
      path: ["cells", familyCellKey({ familyName, typeName: TYPE, parameter: "Model" }), "edit"],
      value: { value: { value: `${familyName} 2`, storageType: "String" } },
    })),
  );
  const previewRef = crypto.randomUUID();
  expect(await world.run("families.apply.preview", {}, previewRef)).toEqual({
    id: previewRef,
    state: "succeeded",
    error: "",
  });
  expect(await world.run("families.apply", { previewRef })).toMatchObject({
    state: "succeeded",
    error: "",
  });
  expect(world.applied).toEqual(
    [GRILLE, SUPPLY].map((family) => ({
      families: [family],
      types: { [TYPE]: { Model: `${family} 2` } },
    })),
  );
});
