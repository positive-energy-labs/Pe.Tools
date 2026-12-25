import { expect, test } from "vite-plus/test";
import { familiesPage, familiesWorld, stagedIn } from "./families-apply-world.ts";
import { GRILLE, PATCHES, SUPPLY, TYPE } from "./families-model.ts";

const REASON = "Open in Revit with unsaved changes. Save and close it first.";
const change = (family: string, parameter: string, value: string) =>
  expect.stringMatching(new RegExp(`${family}.*${parameter}.*${value}`));
const about = (lines: readonly string[], ...families: string[]) =>
  lines.filter((line) => families.some((family) => line.includes(family)));
const onlySupply = [{ families: [SUPPLY], types: { [TYPE]: { Model: "SD-24" } } }];

async function readFamilies(name: string) {
  const world = await familiesWorld();
  const page = await familiesPage(world, name);
  await page.accept("Pea's scope");
  await page.read();
  return { world, page };
}
async function editBoth(name: string) {
  const { world, page } = await readFamilies(name);
  await page.stagesWithoutTyping(SUPPLY, "Model", "SD-24");
  await page.stagesWithoutTyping(GRILLE, "Model", "RG-24");
  return { world, page };
}

test.each([
  ["", false],
  [", after a reload", true],
])(
  "Chromium: Apply sends the grid edit it shows, not an older choice of Pea in Work%s",
  async (when, reload) => {
    const { world, page } = await readFamilies(`old-choice${when.replaceAll(/\W+/g, "-")}`);
    world.storesOldChoice();
    await page.stagesWithoutTyping(SUPPLY, "Model", "SD-24");
    if (reload) await page.reload();
    const { shown, sent } = await page.apply("only");
    expect.soft(about(shown, SUPPLY)).toEqual([change(SUPPLY, "Model", "SD-24")]);
    expect.soft(sent).toEqual(onlySupply);
    expect(world.held[SUPPLY]).toEqual({ Model: "SD-24", Manufacturer: "First" });
  },
  120_000,
);

test("Chromium: Apply names and writes the patch Pea staged, and clears it", async () => {
  const { world, page } = await readFamilies("patch");
  const content = JSON.stringify({
    $schema: PATCHES,
    select: { names: [SUPPLY] },
    patch: { types: { [TYPE]: { Model: "SD-24" } } },
  });
  const value = { value: { path: "edit/pea.json", content } };
  await world.peaStages([{ path: ["patch", "edit"], value }]);
  await page.accept("Pea's patch");
  const { shown, sent } = await page.apply("only");
  expect.soft(shown.join("\n")).toContain("edit/pea.json");
  expect.soft(sent).toEqual(onlySupply);
  expect((await world.doc()).patch.edit ?? null).toBeNull();
}, 120_000);

test("Chromium: a person applies the saved Pod file Pea staged, and /pods names its version", async () => {
  const { world, page } = await readFamilies("saved-file");
  const saved = world.savesPodFile("settings/grilles.json", {
    $schema: PATCHES,
    select: { names: [SUPPLY] },
    patch: { types: { [TYPE]: { Model: "SD-24" } } },
  });
  await world.peaStages([{ path: ["patch", "edit"], value: { value: saved } }]);
  await page.accept("Pea's patch");
  const { shown, sent } = await page.apply("only");
  expect.soft(shown.join("\n")).toContain(`${saved.pod}:${saved.path}`);
  expect.soft(sent).toEqual(onlySupply);
  await page.opensPodFile(saved);
  await expect.poll(page.text).toContain(`${saved.sha256.slice(0, 12)} · these bytes`);
  expect(await page.text()).not.toContain("draft");
}, 120_000);

test("Chromium: Apply says why when Revit refuses every edited family", async () => {
  const { world, page } = await readFamilies("refused-all");
  await page.stagesWithoutTyping(GRILLE, "Model", "RG-24");
  world.refusing.set(GRILLE, REASON);
  const { errors, sent } = await page.applyRefused();
  expect.soft(sent).toEqual([]);
  expect.soft(stagedIn(await world.doc())).toEqual(["RG-24"]);
  expect(errors).toContain(`${GRILLE}: ${REASON}`);
}, 120_000);

test("Chromium: Apply writes one family, names the one Revit refuses and keeps its edit", async () => {
  const { world, page } = await editBoth("refused-one");
  world.refusing.set(GRILLE, REASON);
  const { errors, sent } = await page.apply("only");
  expect.soft(sent).toEqual(onlySupply);
  expect.soft(stagedIn(await world.doc())).toEqual(["RG-24"]);
  expect(errors.join("\n")).toContain(`${GRILLE} (${REASON})`);
}, 120_000);

test("Chromium: Undo does not take back a step Revit wrote in part", async () => {
  const { world, page } = await readFamilies("refused-undo");
  await world.editsInOneStep([
    [SUPPLY, "Model", "SD-24"],
    [GRILLE, "Model", "RG-24"],
  ]);
  await page.current();
  world.refusing.set(GRILLE, REASON);
  const { sent } = await page.apply("only");
  expect(sent).toEqual(onlySupply);
  await page.undo();
  expect(stagedIn(await world.doc())).toEqual(["RG-24"]);
  expect(world.held[SUPPLY]!.Model).toBe("SD-24");
  expect(JSON.stringify(page.seen)).toContain("already consumed it");
}, 120_000);
