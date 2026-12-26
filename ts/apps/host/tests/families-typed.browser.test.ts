import { expect, test } from "vite-plus/test";
import { familiesPage, familiesWorld } from "./families-apply-world.ts";
import { SUPPLY, TYPE } from "./families-model.ts";

const row = (value: string) => `${SUPPLY} / ${TYPE} / Model: SD-20 to ${value}`;
const stagedValues = (doc: {
  readonly targets?: Record<
    string,
    { readonly edit?: { readonly delete?: true; readonly value?: unknown } }
  >;
}) =>
  Object.values(doc.targets ?? {}).flatMap(({ edit }) =>
    edit ? [edit.delete ? "" : edit.value] : [],
  );

async function readFamilies(name: string, more: Record<string, string> = {}) {
  const world = await familiesWorld();
  Object.assign(world.held[SUPPLY]!, more);
  const page = await familiesPage(world, name);
  await page.read();
  return { world, page, staged: async () => stagedValues((await world.paramWork()).doc) };
}

test.each([
  ["nobody accepted", {}],
  ["a person accepted", { acceptedBy: "human" }],
])(
  "Chromium: a typed value is staged and written, not Pea's older choice that %s",
  async (who, review) => {
    const { world, page, staged } = await readFamilies(`typed-${who.replaceAll(" ", "-")}`);
    world.storesOldChoice(review);
    await page.typeParameter(SUPPLY, "Model", "SD-24");
    expect(await page.text()).not.toContain("History detail");
    expect(await staged()).toEqual(["SD-24"]);
    const { errors, sent } = await page.writeParameters("only");
    expect(errors).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0].edits).toEqual([
      expect.objectContaining({
        uniqueId: world.typeUidOf(SUPPLY),
        parameterId: world.paramIdOf("Model"),
        value: "SD-24",
      }),
    ]);
    expect(world.applied).toEqual([]);
    expect(world.held[SUPPLY]).toEqual({ Model: "SD-24", Manufacturer: "First" });
  },
  120_000,
);

test("Chromium: Shift+Delete on a staged text cell clears to blank, Mod+Z brings the typed value back, and spaces read blank", async () => {
  const { world, page, staged } = await readFamilies("delete-text");
  await page.typeParameter(SUPPLY, "Model", "SD-24");
  await page.pressesDelete(SUPPLY, "Model", "Shift+Delete");
  await expect.poll(staged).toEqual([""]);
  await page.current();
  expect.soft(await page.reviewParameters("empty")).toContain(row("blank"));
  expect.soft((await page.undoButton()).hint).toContain(`${SUPPLY} / ${TYPE} / Model`);
  await page.pressesUndo(SUPPLY, "Model");
  await expect.poll(staged).toEqual(["SD-24"]);
  await page.current();
  expect(await page.reviewParameters("restored")).toContain(row("SD-24"));
  await world.peaEditsParams([
    {
      target: {
        at: "parameter",
        canonical: {
          ownerKind: "element-type",
          stableTargetId: world.typeUidOf(SUPPLY),
          parameterId: world.paramIdOf("Model"),
          scope: "type",
        },
      },
      text: "  ",
    },
  ]);
  await page.accept("Pea's spaces");
  expect(await page.reviewParameters("spaces")).toContain(row("blank"));
}, 120_000);

test("Chromium: Delete on a number or a measured cell stages nothing, keeps a staged number and says why", async () => {
  const { page, staged } = await readFamilies("delete-number", { Quantity: "4", Width: "24" });
  const refuses = async (parameter: string, reason: string, kept: unknown[], key = "Delete") => {
    await page.pressesDelete(SUPPLY, parameter, key);
    await expect.poll(page.text).toContain(reason);
    expect(await staged()).toEqual(kept);
    await page.leavesTheRefusedCell(reason);
    expect(await staged()).toEqual(kept);
  };
  await refuses("Width", "Numeric parameter cannot be cleared", []);
  await refuses("Quantity", "Numeric parameter cannot be cleared", []);
  await page.typeParameter(SUPPLY, "Quantity", "6");
  await refuses("Quantity", "Numeric parameter cannot be cleared", ["6"], "Shift+Delete");
}, 120_000);

test("Chromium: a value typed before Parameter Values Work is read is locked and not staged", async () => {
  const { page, staged } = await readFamilies("typed-early");
  const seen = await page.typesBeforeWorkIsRead(SUPPLY, "Model", "new");
  expect.soft(await staged()).toEqual([]);
  expect(seen.hint).toBe("Reading Parameter Values Work…");
  expect({ before: seen.before, after: seen.after }).toEqual({ before: [], after: [] });
}, 120_000);
