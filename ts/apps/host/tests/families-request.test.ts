import { familyCellKey } from "@pe/host-contracts/agent";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { applyOutcome } from "../src/reads/families-outcome.ts";
import {
  EXHAUST,
  familiesHost,
  GRILLE,
  MODELS,
  PATCHES,
  readFamilies,
  SUPPLY,
  TYPE,
} from "./families-model.ts";
import { isOpen } from "./families-unread-world.ts";

const REASON = "Open in Revit with unsaved changes. Save and close it first.";
const locked = (family: string) => `${family} (The family is locked by another user)`;
const source = (names: string[]) => ({
  path: "edit/pea.json",
  content: JSON.stringify({
    $schema: PATCHES,
    select: { names },
    patch: { types: { [TYPE]: { Manufacturer: "Acme" } } },
  }),
});

async function reviewed() {
  const world = await familiesHost();
  await readFamilies(world);
  const last = async () => {
    const { outcomes } = await world.host.value("families.view");
    return outcomes.map(({ message }: { message: string }) => message);
  };
  return {
    ...world,
    last,
    edits: (edits: Record<string, string>) =>
      world.host.stage(
        "families",
        Object.entries(edits).map(([familyName, value]) => ({
          path: [
            "cells",
            familyCellKey({ familyName, typeName: TYPE, parameter: "Model" }),
            "edit",
          ],
          value: { value: { value, storageType: "String" } },
        })),
      ),
    async apply(request: object = {}) {
      const previewRef = crypto.randomUUID();
      const preview = await world.run("families.apply.preview", request, previewRef);
      if (preview.state === "refused")
        return { state: "refused", error: JSON.parse(preview.error).error.message as string };
      const { state, error } =
        preview.state === "succeeded"
          ? await world.run("families.apply", { ...request, previewRef })
          : preview;
      return { state, error };
    },
  };
}

test("families.apply writes the source in its request and leaves the staged grid edit", async () => {
  const world = await reviewed();
  await world.edits({ [GRILLE]: "RG-24" });
  expect(await world.apply({ source: source([SUPPLY]) })).toEqual({
    state: "succeeded",
    error: "",
  });
  expect(world.applied).toEqual([
    { families: [SUPPLY], types: { [TYPE]: { Manufacturer: "Acme" } } },
  ]);
  expect(JSON.stringify((await world.doc()).cells)).toContain("RG-24");
});

test("Pea cannot stage a choice for families.apply in Work", async () => {
  const world = await reviewed();
  const value = { value: { source: source([SUPPLY]) } };
  await expect(
    world.peaStages([{ path: ["writeIntent", "families.apply", "edit"], value }]),
  ).rejects.toThrow("families.apply reads its choice from the request, not from writeIntent");
  expect(await world.apply()).toMatchObject({ error: expect.stringContaining("No staged") });
  expect(world.applied).toEqual([]);
});

test.each([
  [1, "grid edit"],
  [2, "grid edits"],
])("a patch beside %i grid edits is refused, with the way out", async (count, edits) => {
  const world = await reviewed();
  await world.peaStages([{ path: ["patch", "edit"], value: { value: source([SUPPLY]) } }]);
  await world.edits(Object.fromEntries([SUPPLY, GRILLE].slice(0, count).map((x) => [x, "New"])));
  const { error } = await world.apply();
  expect(error).toBe(
    `The patch edit/pea.json and ${count} ${edits} cannot be written together. Ask Pea to remove the patch or to clear the ${edits}.`,
  );
  expect(world.applied).toEqual([]);
});

const MODEL = ["cells", familyCellKey({ familyName: SUPPLY, typeName: TYPE, parameter: "Model" })];
test.each([
  ["the patch", ["patch", "edit"], { Model: "SD-24" }],
  ["a person's grid edit", [...MODEL, "edit"], { Manufacturer: "Acme" }],
])("Only the author removes %s and Apply writes what is left", async (_, path, left) => {
  const world = await reviewed();
  await world.peaStages([{ path: ["patch", "edit"], value: { value: source([SUPPLY]) } }]);
  await world.edits({ [SUPPLY]: "SD-24" });
  expect(await world.apply()).not.toMatchObject({ state: "succeeded" });
  if (path[0] === "cells") {
    await expect(world.peaStages([{ path }])).rejects.toThrow();
    await world.host.stage("families", [{ path }]);
  } else await world.peaStages([{ path }]);
  expect(await world.apply()).toEqual({ state: "succeeded", error: "" });
  expect(world.applied).toEqual([{ families: [SUPPLY], types: { [TYPE]: left } }]);
});

const SAVED = "settings/grilles.json";
const patchOf = (Model: string) => ({
  $schema: PATCHES,
  select: { names: [SUPPLY] },
  patch: { types: { [TYPE]: { Model } } },
});
async function staged(file: object) {
  const world = await reviewed();
  const saved = world.savesPodFile(SAVED, file);
  await world.peaStages([{ path: ["patch", "edit"], value: { value: saved } }]);
  return { ...world, saved };
}

test("a person applies the saved Pod file Pea staged, and its run names that version", async () => {
  const world = await staged(patchOf("SD-24"));
  const { pod, path, sha256 } = world.saved;
  const model = world.savesPodFile("settings/model.json", familyModel);
  const other = await world.apply({ sources: [{ source: model, familyNames: [SUPPLY] }] });
  expect(other.error).toBe("Plan the exact native patch source staged in Families Work");
  expect(await world.apply()).toEqual({ state: "succeeded", error: "" });
  expect(world.applied).toEqual([{ families: [SUPPLY], types: { [TYPE]: { Model: "SD-24" } } }]);
  expect(world.sources).toEqual([{ origin: "SavedMember", id: pod, path, sha256 }]);
  expect((await world.doc()).patch.edit ?? null).toBeNull();
  const runs = async () =>
    (await world.host.value("pods.author", { pod, path, runs: "member" })).runs;
  await expect.poll(runs).toMatchObject([{ receipt: { memberPath: path, memberSha256: sha256 } }]);
});

test("a saved Pod file that changed after Pea staged it is refused", async () => {
  const world = await staged(patchOf("SD-24"));
  world.savesPodFile(SAVED, patchOf("SD-30"));
  const { error } = await world.apply();
  expect(error).toContain("The member changed after it was reviewed.");
  expect(world.applied).toEqual([]);
});

const { $schema: _schema, ...unnamed } = patchOf("SD-24");
const { patch, ...preset } = { ...patchOf("SD-24"), $preset: "@local/base.json" };
test.each([
  ["takes its patch from a preset", preset],
  ["names no schema", unnamed],
])("a saved patch that %s is written", async (_, file) => {
  const world = await reviewed();
  world.savesPodFile("settings/base.json", { patch });
  const value = { value: world.savesPodFile(SAVED, file) };
  await world.peaStages([{ path: ["patch", "edit"], value }]);
  expect(await world.apply()).toEqual({ state: "succeeded", error: "" });
  expect(world.applied).toEqual([{ families: [SUPPLY], types: { [TYPE]: { Model: "SD-24" } } }]);
});

const familyModel = {
  $schema: MODELS,
  family: { name: SUPPLY, category: "Air Terminals" },
  types: { [TYPE]: { Model: "SD-24" } },
};
const noPatch = `Only a family patch can be staged at patch.edit, a file with a patch object. ${SAVED} has none.`;
const unnamedModel = `${SAVED} has no patch object, as a family model has none, so name the families it is for: sources: [{ source, familyNames }] in families.apply, or familyNames beside source in families.plan.`;
test.each([
  ["has no patch", { $schema: PATCHES, select: { names: [SUPPLY] } }],
  ["has a list for its patch", { ...patchOf("SD-24"), patch: [] }],
  ["is a family model", familyModel],
])("a staged Pod file that %s is refused before Revit plans it", async (_, file) => {
  const world = await staged(file);
  const { error } = await world.apply();
  expect.soft(error).toBe(noPatch);
  expect.soft(world.planned).toEqual([]);
  expect(world.applied).toEqual([]);
});

test.each([
  ["source", (saved: object) => ({ source: saved })],
  ["sources", (saved: object) => ({ sources: [{ source: saved }] })],
])(
  "a saved family model sent as %s without a family is written to no family",
  async (_, request) => {
    const world = await reviewed();
    const sent = request(world.savesPodFile(SAVED, familyModel));
    const { error } = await world.apply(sent);
    expect.soft(error).toBe(unnamedModel);
    expect.soft(world.planned).toEqual([]);
    expect(world.applied).toEqual([]);
  },
);

test("families.save-draft refuses a saved Pod file instead of saving an empty one", async () => {
  const world = await staged(patchOf("SD-24"));
  const copy = join(world.host.userHome, "Pods", "copies");
  world.savesPodFile("settings/other.json", {}, "copies");
  const { error } = await world.run("families.save-draft", { pod: "copies" });
  expect(existsSync(join(copy, SAVED))).toBe(false);
  expect(error).toContain("The staged patch is already a saved Pod file");
});

test.each([
  ["no patch", { content: "{}" }, "Supply JSON for the native Family Foundry patches schema"],
  ["a field too many", { ...source([SUPPLY]), note: "x" }, "patch.edit.value.note: Unknown field"],
])("a draft with %s is refused where Pea stages it, with the reason", async (_, draft, reason) => {
  const world = await reviewed();
  const value = { value: { path: "edit/pea.json", ...draft } };
  await expect(world.peaStages([{ path: ["patch", "edit"], value }])).rejects.toThrow(reason);
});

test("a family that already has the value is neither an error nor left out", async () => {
  const world = await reviewed();
  await world.edits({ [SUPPLY]: "SD-20", [GRILLE]: "RG-24" });
  expect(await world.apply()).toEqual({ state: "succeeded", error: "" });
  expect(world.applied.map(({ families }) => families)).toEqual([[GRILLE]]);
  await expect.poll(world.last).toEqual(["1 families converged"]);
});

test("Nothing to write says that the families already have the values", async () => {
  const world = await reviewed();
  await world.edits({ [SUPPLY]: "SD-20", [GRILLE]: "RG-10" });
  const { error } = await world.apply();
  expect(error).toBe("Nothing to write. The families already have these values.");
});

test("Nothing to write names the changed family that include leaves out", async () => {
  const world = await reviewed();
  await world.edits({ [SUPPLY]: "SD-24", [GRILLE]: "RG-10" });
  const { error } = await world.apply({ include: [GRILLE] });
  expect(error).toBe(`Nothing to write. ${SUPPLY}: not named in include`);
});

test("the result names the family Revit refused beside the one written", async () => {
  const world = await reviewed();
  await world.edits({ [SUPPLY]: "SD-24", [GRILLE]: "RG-24" });
  world.refusing.set(GRILLE, REASON);
  expect(await world.apply()).toEqual({ state: "succeeded", error: "" });
  expect(world.applied.map(({ families }) => families)).toEqual([[SUPPLY]]);
  await expect.poll(world.last).toEqual([`1 written, 1 failed or left out: ${GRILLE} (${REASON})`]);
});

test("the page names the family it could not read and the family it could not write, side by side", async () => {
  const world = await reviewed();
  world.unread.add(EXHAUST);
  await world.host.documentChanged(++world.now.revision);
  await readFamilies(world);
  const unread = `1 family was not fully read: ${EXHAUST} (${isOpen(EXHAUST).message})`;
  await expect.poll(world.last).toEqual([unread]);
  await world.edits({ [SUPPLY]: "SD-24", [GRILLE]: "RG-24" });
  world.refusing.set(GRILLE, REASON);
  expect(await world.apply()).toEqual({ state: "succeeded", error: "" });
  await expect
    .poll(world.last)
    .toEqual([unread, `1 written, 1 failed or left out: ${GRILLE} (${REASON})`]);
});

test("a write that stops also names the family Revit refused in the preview", async () => {
  const world = await reviewed();
  await world.edits({ [SUPPLY]: "SD-24", [GRILLE]: "RG-24", [EXHAUST]: "EG-24" });
  world.refusing.set(GRILLE, REASON);
  world.failing.add(SUPPLY);
  const error = `Written: ${EXHAUST}. Failed or left out: ${GRILLE} (${REASON}), ${locked(SUPPLY)}.`;
  expect(await world.apply()).toEqual({ state: "incomplete", error });
  await expect
    .poll(world.last)
    .toEqual([`did not finish; some families may have been written: ${error}`]);
});

test.each([
  ["nobody accepted", {}],
  ["a person accepted", { acceptedBy: "human" }],
])(
  "an older choice in Work that %s is never written, the person's grid edit is",
  async (_, review) => {
    const world = await reviewed();
    world.storesOldChoice(review);
    expect(JSON.stringify((await world.doc()).writeIntent)).toContain("Acme");
    await world.edits({ [SUPPLY]: "SD-24" });
    expect(await world.apply()).toEqual({ state: "succeeded", error: "" });
    expect(world.applied).toEqual([{ families: [SUPPLY], types: { [TYPE]: { Model: "SD-24" } } }]);
  },
);

test.each([
  [
    "the first fails",
    EXHAUST,
    `Not started: ${GRILLE}, ${SUPPLY}. Failed or left out: ${locked(EXHAUST)}.`,
  ],
  [
    "the second fails",
    GRILLE,
    `Written: ${EXHAUST}. Not started: ${SUPPLY}. Failed or left out: ${locked(GRILLE)}.`,
  ],
  [
    "the last fails",
    SUPPLY,
    `Written: ${EXHAUST}, ${GRILLE}. Failed or left out: ${locked(SUPPLY)}.`,
  ],
])("a write of three families that stops names each when %s", async (_, failing, reason) => {
  const world = await reviewed();
  await world.edits({ [SUPPLY]: "SD-24", [GRILLE]: "RG-24", [EXHAUST]: "EG-24" });
  world.failing.add(failing);
  expect(await world.apply()).toEqual({ state: "incomplete", error: reason });
  await expect
    .poll(world.last)
    .toEqual([`did not finish; some families may have been written: ${reason}`]);
});

test("a patch that fails for two families names both", async () => {
  const world = await reviewed();
  world.failing.add(SUPPLY).add(GRILLE);
  const error = `Failed or left out: ${locked(SUPPLY)}, ${locked(GRILLE)}.`;
  expect(await world.apply({ source: source([SUPPLY, GRILLE]) })).toEqual({
    state: "incomplete",
    error,
  });
});

test("a family that fails without a message is named, and that there was none", async () => {
  const world = await reviewed();
  world.unconverged.add(SUPPLY);
  expect(await world.apply({ source: source([SUPPLY]) })).toEqual({
    state: "incomplete",
    error: `Failed or left out: ${SUPPLY} (no reason given).`,
  });
});

test("a second source that fails does not hide the family the first one failed for", async () => {
  const world = await reviewed();
  world.failing.add(GRILLE).add(EXHAUST);
  const sources = [[SUPPLY, GRILLE], [EXHAUST]].map((names) => ({ source: source(names) }));
  const error = `Written: ${SUPPLY}. Failed or left out: ${locked(GRILLE)}, ${locked(EXHAUST)}.`;
  expect(await world.apply({ sources })).toEqual({ state: "incomplete", error });
});

const options = { executionOptions: { suppressWarnings: true } };
test.each([
  ["familyNames alone", { familyNames: [SUPPLY] }, false],
  ["familyNames beside a plan", { familyNames: [SUPPLY] }, true],
  ["executionOptions alone", options, false],
])("%s are refused by name instead of ignored", async (_, loose, planned) => {
  const world = await reviewed();
  await world.edits({ [SUPPLY]: "SD-24", [GRILLE]: "RG-24" });
  const plan = randomUUID();
  if (planned) expect((await world.run("families.plan", {}, plan)).state).toBe("succeeded");
  const request = { ...loose, ...(planned && { plan }) };
  for (const key of ["families.apply.preview", "families.apply"]) {
    const { state, error } = await world.run(key, request);
    expect.soft(state).toBe("refused");
    expect.soft(error).toContain("families.apply takes { source, sources, include, plan }");
    expect.soft(error).toContain(`Unrecognized here: ${Object.keys(loose).join()}.`);
  }
  expect(world.applied).toEqual([]);
});

test.each([
  ["familyNames", { familyNames: [SUPPLY] }],
  ["executionOptions", options],
])("families.plan refuses %s without a source", async (_, loose) => {
  const world = await reviewed();
  await world.edits({ [SUPPLY]: "SD-24", [GRILLE]: "RG-24" });
  const { state, error } = await world.run("families.plan", loose);
  expect.soft(state).toBe("refused");
  expect.soft(error).toContain("familyNames and executionOptions need a source beside them");
  expect(world.planned).toEqual([]);
});

test.each([
  [
    "lost",
    { state: "unknown", error: "No answer", steps: [{}] },
    "did not finish; some families may have been written: No answer",
  ],
  [
    "running",
    { state: "running", steps: [{}] },
    "not finished yet; some families may have been written: families.apply running",
  ],
  [
    "cancelled after sending",
    { state: "cancelled", error: "Cancelled in Revit", steps: [{}] },
    "did not finish; some families may have been written: Cancelled in Revit",
  ],
  [
    "cancelled before sending",
    { state: "cancelled", error: "Cancelled", notDispatched: true, steps: [] },
    `nothing ran: ${SUPPLY} (Cancelled)`,
  ],
])("a write that is %s never claims more than is known", (_, receipt, message) => {
  expect(applyOutcome(receipt, [SUPPLY])?.message).toBe(message);
});
