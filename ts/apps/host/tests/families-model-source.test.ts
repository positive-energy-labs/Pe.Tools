import { expect, test } from "vite-plus/test";
import { CATEGORY, familiesHost, MODELS, readFamilies, SUPPLY, TYPE } from "./families-model.ts";

const familyModel = {
  path: "edit/pea.json",
  content: JSON.stringify({
    $schema: MODELS,
    family: { name: SUPPLY, category: CATEGORY },
    types: { [TYPE]: { Model: "SD-24" } },
  }),
};
const named = { source: familyModel, familyNames: [SUPPLY] };
const sentence =
  "edit/pea.json has no patch object, as a family model has none, so name the families it is for: sources: [{ source, familyNames }] in families.apply, or familyNames beside source in families.plan.";

async function opened() {
  const world = await familiesHost();
  await readFamilies(world);
  return {
    ...world,
    async peaApplies(request: object) {
      const preview = await world.peaDoes("families.apply.preview", request);
      return {
        preview,
        applied: await world.peaDoes("families.apply", {
          ...request,
          previewRef: JSON.parse(preview).result?.id,
        }),
      };
    },
  };
}

test("families.plan plans a family model only for the family named beside it", async () => {
  const world = await opened();
  const said = await world.peaDoes("families.plan", { source: familyModel });
  expect.soft(world.planned).toEqual([]);
  expect(said).toContain(sentence);
  await world.peaDoes("families.plan", named);
  expect(world.planned).toEqual([[SUPPLY]]);
});

const written = [{ families: [SUPPLY], types: { [TYPE]: { Model: "SD-24" } } }];
test.each<[string, object]>([
  ["as source", { source: familyModel }],
  ["inside sources", { sources: [{ source: familyModel }] }],
])(
  "Pea applies a family model only to the family named, with no person asked, %s",
  async (_, value) => {
    const world = await opened();
    const refused = await world.peaApplies(value);
    expect.soft(world.planned).toEqual([]);
    expect.soft(world.applied).toEqual([]);
    expect(refused.preview).toContain(sentence);
    const said = await world.peaApplies({ sources: [named] });
    expect(JSON.parse(said.preview)).toMatchObject({
      status: "succeeded",
      result: { state: "succeeded" },
    });
    expect(JSON.parse(said.applied)).toMatchObject({
      status: "succeeded",
      result: { state: "succeeded" },
    });
    expect(world.applied).toEqual(written);
  },
);

test.each([
  ["an empty list of names", [], "Name at least one family.", [[]]],
  [
    "a name in other capitals",
    ["supply diffuser"],
    "Families supply diffuser are outside the reviewed scope",
    [],
  ],
])(
  "Pea applies a family model for %s, and nothing is written",
  async (_, familyNames, reason, asked) => {
    const world = await opened();
    const refused = await world.peaApplies({ sources: [{ source: familyModel, familyNames }] });
    expect.soft(world.applied).toEqual([]);
    expect.soft(world.planned).toEqual(asked);
    expect(refused.preview).toContain(reason);
  },
);
