import { expect, test } from "vite-plus/test";
import { familiesPage, familiesWorld, stagedIn } from "./families-apply-world.ts";
import { SUPPLY, TYPE } from "./families-model.ts";

const row = (value: string) => `${SUPPLY} / ${TYPE} / Model: observed value to ${value}`;

async function readFamilies(name: string, more: Record<string, string> = {}) {
  const world = await familiesWorld();
  Object.assign(world.held[SUPPLY]!, more);
  const page = await familiesPage(world, name);
  await page.accept("Pea's scope");
  await page.read();
  return { world, page, staged: async () => stagedIn(await world.doc()) };
}

test.each([
  ["nobody accepted", {}],
  ["a person accepted", { acceptedBy: "human" }],
])(
  "Chromium: a typed value is staged and written, not Pea's older choice that %s",
  async (who, review) => {
    const { world, page, staged } = await readFamilies(`typed-${who.replaceAll(" ", "-")}`);
    world.storesOldChoice(review);
    await page.type(SUPPLY, "Model", "SD-24");
    expect(await page.text()).not.toContain("History detail");
    expect(await staged()).toEqual(["SD-24"]);
    const { sent } = await page.apply("only");
    expect(sent).toEqual([{ families: [SUPPLY], types: { [TYPE]: { Model: "SD-24" } } }]);
    expect(world.held[SUPPLY]).toEqual({ Model: "SD-24", Manufacturer: "First" });
  },
  120_000,
);

test("Chromium: Delete on a text cell stages an empty text that reads blank, and Mod+Z brings the typed value back", async () => {
  const { world, page, staged } = await readFamilies("delete-text");
  await page.type(SUPPLY, "Model", "SD-24");
  await page.pressesDelete(SUPPLY, "Model");
  await expect.poll(staged).toEqual([""]);
  await page.current();
  expect.soft(await page.reviews("empty")).toContain(row("blank"));
  expect.soft((await page.undoButton()).hint).toContain("Model to blank");
  await page.pressesUndo();
  await expect.poll(staged).toEqual(["SD-24"]);
  await page.current();
  expect(await page.reviews("restored")).toContain(row("SD-24"));
  await world.editsInOneStep([[SUPPLY, "Model", "  "]]);
  await page.current();
  expect(await page.reviews("spaces")).toContain(row("blank"));
}, 120_000);

test("Chromium: Delete on a number or a measured cell stages nothing, keeps a staged number and says why", async () => {
  const { page, staged } = await readFamilies("delete-number", { Quantity: "4", Width: "24" });
  const refuses = async (parameter: string, reason: string, kept: string[]) => {
    await page.pressesDelete(SUPPLY, parameter);
    await expect.poll(page.text).toContain(reason);
    expect(await staged()).toEqual(kept);
    await page.leavesTheRefusedCell(reason);
    expect(await staged()).toEqual(kept);
  };
  await refuses("Width", "blank commits nothing — a cleared cell is not zero", []);
  await refuses("Quantity", "Enter a whole number within the Revit integer range.", []);
  await page.type(SUPPLY, "Quantity", "6");
  await refuses("Quantity", "Enter a whole number within the Revit integer range.", ["6"]);
}, 120_000);

test("Chromium: today, not as wanted, a value typed before Work is read is not staged, and the page does not say so", async () => {
  const { page, staged } = await readFamilies("typed-early");
  const seen = await page.typesBeforeWorkIsRead(SUPPLY, "Model", "new");
  expect.soft(await staged()).toEqual([]);
  expect(seen).toEqual({ before: [], after: [] });
}, 120_000);
