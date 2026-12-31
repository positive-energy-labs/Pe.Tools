import { familyCellKey } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { CATEGORY, familiesHost, readFamilies, SUPPLY, TYPE } from "./families-model.ts";

const MODEL_KEY = familyCellKey({ familyName: SUPPLY, typeName: TYPE, parameter: "Model" });
const modelEdit = (value: string) => [
  { path: ["cells", MODEL_KEY, "edit"], value: { value: { value, storageType: "String" } } },
];

async function writeFamilies(typed: string, proposed: string | null) {
  const world = await familiesHost();
  await world.host.stage("families", [
    {
      path: ["scope", "edit"],
      value: { value: { categoryNames: [CATEGORY], familyNames: [], placementScope: "AllLoaded" } },
    },
  ]);
  expect((await world.doc()).scope.edit?.by).toBe("human");
  await readFamilies(world);
  await world.host.stage("families", modelEdit(typed));
  if (proposed !== null) await world.peaStages(modelEdit(proposed), false);
  const before = (await world.doc()).cells[MODEL_KEY];
  const previewId = crypto.randomUUID();
  const preview = await world.run("families.apply.preview", {}, previewId);
  const write = await world.run(
    "families.apply",
    preview.state === "succeeded" ? { previewRef: previewId } : {},
  );
  const firstApplied = [...world.applied];
  const afterRefusal = (await world.doc()).cells[MODEL_KEY];
  let afterAccept: Awaited<ReturnType<typeof world.run>> | null = null;
  if (proposed !== null) {
    await readFamilies(world);
    await world.host.stage("families", modelEdit(proposed));
    const nextId = crypto.randomUUID();
    const nextPreview = await world.run("families.apply.preview", {}, nextId);
    expect(nextPreview, nextPreview.error).toMatchObject({ state: "succeeded" });
    afterAccept = await world.run("families.apply", { previewRef: nextId });
  }
  return {
    firstApplied,
    applied: world.applied,
    held: world.held[SUPPLY]!.Model,
    preview,
    write,
    afterAccept,
    cell: before,
    afterRefusal,
  };
}

test("a typed family cell value goes straight into what families.apply sends", async () => {
  const typed = await writeFamilies("SD-30", null);
  expect(typed.applied, JSON.stringify(typed, null, 2)).toEqual([
    { families: [SUPPLY], types: { [TYPE]: { Model: "SD-30" } } },
  ]);
  expect(typed.held).toBe("SD-30");
});

test("Pea's unreviewed family cell value over a typed one does not block families.apply, sends the typed value, and leaves Pea's suggestion waiting", async () => {
  const typed = await writeFamilies("SD-30", null);
  const covered = await writeFamilies("SD-30", "SD-99");
  const shown = JSON.stringify({ typed, covered }, null, 2);
  expect(typed.applied, shown).toEqual([
    { families: [SUPPLY], types: { [TYPE]: { Model: "SD-30" } } },
  ]);
  expect(covered.cell, shown).toMatchObject({
    edit: { value: { value: "SD-30", storageType: "String" }, by: "human" },
    suggestion: { value: { value: "SD-99", storageType: "String" }, by: "pea" },
  });
  expect(covered.cell?.suggestion?.acceptedBy, shown).toBeUndefined();
  expect(covered.preview, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(covered.write, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(covered.firstApplied, shown).toEqual(typed.applied);
  expect(covered.afterRefusal?.edit).toBeUndefined();
  expect(covered.afterRefusal?.suggestion, shown).toMatchObject({
    value: { value: "SD-99", storageType: "String" },
    by: "pea",
  });
  expect(covered.afterAccept, shown).toMatchObject({ state: "succeeded" });
  expect(covered.afterAccept?.suggestionsWaiting).toBeUndefined();
  expect(covered.held, shown).toBe("SD-99");
});
