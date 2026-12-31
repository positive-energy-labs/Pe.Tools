import { canonicalTargetKey } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { familiesPage, familiesWorld, stagedParamsIn } from "./families-apply-world.ts";
import { FAN, FAN_TYPE, PATCHES, SUPPLY, TYPE } from "./families-model.ts";

async function readFamilies(
  name: string,
  options: { readonly includeFan?: boolean; readonly projectBound?: readonly string[] } = {},
) {
  const world = await familiesWorld(options);
  const page = await familiesPage(world, name);
  await page.read();
  return { world, page };
}

test("Chromium: stage 450 CFM on a loaded fan type in /families, preview 1 write affecting 6 fans, keep unrelated draft, reopen shows what Revit kept, no .rfa/family.json", async () => {
  const { world, page } = await readFamilies("fan-type-shared-edit", { includeFan: true });
  await page.shows(FAN, "Flow", "500 CFM");

  const unrelatedCanonical = {
    ownerKind: "element" as const,
    stableTargetId: world.unrelated.uniqueId,
    parameterId: world.unrelated.parameterId,
    scope: "instance" as const,
  };
  const unrelatedKey = canonicalTargetKey(unrelatedCanonical);
  await world.peaEditsParams([
    { target: { at: "parameter", canonical: unrelatedCanonical }, text: "M-9" },
  ]);
  await page.current();

  const fanKey = await page.typeParameter(FAN, "Flow", "450 CFM");
  await page.showsChange(FAN, "Flow", "500 CFM", "450 CFM", { stagedBy: "human" });

  const shared = await world.paramWork();
  expect(shared.doc.targets[fanKey]?.edit).toMatchObject({
    by: "human",
    value: { value: "450", unit: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1" },
  });
  expect(shared.doc.targets[unrelatedKey]?.suggestion).toMatchObject({
    by: "pea",
    value: "M-9",
  });

  const { shown, errors, sent } = await page.writeParameters("fan-flow");
  expect(errors).toEqual([]);
  expect(shown.join("\n")).toContain(`${FAN} / ${FAN_TYPE} / Flow: 500 CFM → 450 CFM`);
  expect(shown.join("\n")).toContain(`${FAN} ${FAN_TYPE} (type): affects 6 placed`);
  expect(shown.join("\n")).not.toContain("M-9");
  expect(sent).toHaveLength(1);
  expect(sent[0].edits).toHaveLength(1);
  expect(sent[0].edits[0]).toMatchObject({
    uniqueId: world.typeUidOf(FAN),
    parameterId: world.paramIdOf("Flow"),
    value: "450",
  });
  expect(world.applied).toEqual([]);
  expect(world.held[FAN]!.Flow).toBe("450");
  expect(world.unrelated.rawValue).toBe("M-1");

  const after = await world.paramWork();
  expect(after.doc.targets[fanKey]?.edit).toBeUndefined();
  expect(after.doc.targets[unrelatedKey]).toEqual(shared.doc.targets[unrelatedKey]);

  await page.reload();
  await page.shows(FAN, "Flow", "450 CFM");
  const reopened = (await world.paramWork()).doc;
  expect(stagedParamsIn(reopened)).toEqual([]);
  expect(reopened.targets[unrelatedKey]).toMatchObject({
    edit: null,
    suggestion: { by: "pea", value: "M-9" },
  });
}, 120_000);

test("Chromium: Pea proposes 450 CFM beside the 500 CFM reading, Families accepts and writes it, and Put back restores 500 CFM", async () => {
  const { world, page } = await readFamilies("cross-view-pea-to-families", { includeFan: true });
  const fanCanonical = {
    ownerKind: "element-type" as const,
    stableTargetId: world.typeUidOf(FAN),
    parameterId: world.paramIdOf("Flow"),
    scope: "type" as const,
  };
  const fanKey = canonicalTargetKey(fanCanonical);
  await world.peaEditsParams([
    { target: { at: "parameter", canonical: fanCanonical }, text: "450 CFM" },
  ]);
  await page.current();
  await page.showsChange(FAN, "Flow", "500 CFM", "450 CFM", { stagedBy: null, proposal: true });
  expect(await page.text()).toContain("Pea proposes");
  expect((await world.paramWork()).doc.targets[fanKey]).toMatchObject({
    edit: null,
    suggestion: { by: "pea", value: { value: "450" } },
  });

  await page.accept("Pea's airflow");
  await page.showsChange(FAN, "Flow", "500 CFM", "450 CFM", { stagedBy: "pea", proposal: false });
  const accepted = (await world.paramWork()).doc.targets[fanKey];
  expect(accepted?.edit).toMatchObject({ by: "pea", acceptedBy: "human", value: { value: "450" } });
  expect(accepted?.suggestion).toBeUndefined();
  const { shown } = await page.writeParameters("pea-airflow");
  expect(shown.join("\n")).toContain("1 write affecting 6 placed elements");
  expect(world.held[FAN]!.Flow).toBe("450");
  expect(world.applied).toEqual([]);

  await page.reload();
  await page.shows(FAN, "Flow", "450 CFM");

  await page.putBackFirst(new RegExp(`Put back ${FAN} ${FAN_TYPE}.*Flow`));
  await expect.poll(() => world.held[FAN]!.Flow).toBe("500");
  await page.shows(FAN, "Flow", "500 CFM");
  expect((await world.paramWork()).doc.targets[fanKey]?.edit).toBeUndefined();
}, 120_000);

test("Chromium: Undo removes a staged parameter draft from parameterValuesWork(doc)", async () => {
  const { world, page } = await readFamilies("param-undo", { includeFan: true });
  const fanKey = await page.typeParameter(FAN, "Flow", "450 CFM");
  expect((await world.paramWork()).doc.targets[fanKey]?.edit).toBeTruthy();
  await page.undo();
  expect((await world.paramWork()).doc.targets[fanKey]?.edit).toBeUndefined();
  await page.shows(FAN, "Flow", "500 CFM");
}, 120_000);

test("Chromium: project-bound Type parameter (ProjectBindingOnly) is editable and writable in /families", async () => {
  const { world, page } = await readFamilies("project-bound-type-edit", {
    includeFan: true,
    projectBound: ["Flow"],
  });
  await page.shows(FAN, "Flow", "500 CFM");
  await page.typeParameter(FAN, "Flow", "450 CFM");
  await page.showsChange(FAN, "Flow", "500 CFM", "450 CFM", { stagedBy: "human" });
  const { shown, errors, sent } = await page.writeParameters("project-bound-flow");
  expect(errors).toEqual([]);
  expect(shown.join("\n")).toContain(`${FAN} / ${FAN_TYPE} / Flow: 500 CFM → 450 CFM`);
  expect(sent).toHaveLength(1);
  expect(world.held[FAN]!.Flow).toBe("450");
}, 120_000);

test("Chromium: Apply names and writes a staged Foundry patch, and clears it", async () => {
  const { world, page } = await readFamilies("patch");
  const content = JSON.stringify({
    $schema: PATCHES,
    select: { names: [SUPPLY] },
    patch: { types: { [TYPE]: { Model: "SD-24" } } },
  });
  await world.peaStages([
    { path: ["patch", "edit"], value: { value: { path: "edit/pea.json", content } } },
  ]);
  await page.current();
  const { shown, sent } = await page.apply("only");
  expect.soft(shown.join("\n")).toContain("edit/pea.json");
  expect.soft(sent).toEqual([{ families: [SUPPLY], types: { [TYPE]: { Model: "SD-24" } } }]);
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
  await page.current();
  const { shown, sent } = await page.apply("only");
  expect.soft(shown.join("\n")).toContain(`${saved.pod}:${saved.path}`);
  expect.soft(sent).toEqual([{ families: [SUPPLY], types: { [TYPE]: { Model: "SD-24" } } }]);
  await page.opensPodFile(saved);
  await expect.poll(page.text).toContain(`${saved.sha256.slice(0, 12)} · these bytes`);
  expect(await page.text()).not.toContain("draft");
}, 120_000);
