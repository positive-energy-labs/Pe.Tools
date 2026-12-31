import { runAction } from "./run-helpers.ts";
import { expect, test } from "vite-plus/test";
import { FAN, TERMINAL } from "./fans-put-back-world.ts";

import {
  KITCHEN,
  openFans,
  openRooms,
  PAGES,
  type Opened,
  type PageCase,
} from "./typed-under-pea-world.ts";

const FLOW = ["equipmentFlows", FAN];
const DROP = ["terminalDrops", TERMINAL];

async function press({ people, writes }: Opened, by: Parameters<Opened["people"]["act"]>[0]) {
  const plan = writes.plan ? await people.act(by, writes.plan) : null;
  const write = await people.act(
    by,
    writes.write,
    plan?.state === "succeeded" && plan.id ? { previewRef: plan.id } : {},
  );
  return { plan, write };
}
const covered = async ({ people }: Opened, { path, mine, peas }: PageCase) => {
  await people.set("person", path, mine);
  await people.set("pea", path, peas);
  const slot = await people.cell(path);
  expect(slot).toMatchObject({
    edit: { by: "human", value: mine },
    suggestion: { by: "pea", value: peas },
  });
  return slot;
};
const done = expect.objectContaining({ state: "succeeded" });

test.each(PAGES.flatMap((row) => (["person", "pea"] as const).map((by) => ({ ...row, by }))))(
  "$page: a Write by $by sends only the typed value while Pea's suggestion stays waiting and counted",
  async (row) => {
    const opened = await row.open();
    await covered(opened, row);

    const { plan, write } = await press(opened, row.by);
    if (plan) expect.soft(plan).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
    expect.soft(write).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
    expect.soft(opened.sent()).toEqual(row.sends(row.mine));
    const after = await opened.people.cell(row.path);
    expect.soft(after.suggestion).toMatchObject({ by: "pea", value: row.peas });
    if (row.stays) expect.soft(after.edit).toMatchObject({ by: "human", value: row.mine });
    else expect.soft(after.edit).toBeNull();
  },
  60_000,
);

test.each(PAGES)(
  "$page: the person types the value again, and it is sent with nothing waiting",
  async (row) => {
    const opened = await row.open();
    await covered(opened, row);
    await opened.people.set("person", row.path, row.mine);
    const { plan, write } = await press(opened, "person");
    if (plan) expect(plan).toMatchObject(done);
    expect(write).toMatchObject(done);
    expect(write.suggestionsWaiting).toBeUndefined();
    expect(opened.sent()).toEqual(row.sends(row.mine));
    const left = await opened.people.cell(row.path);
    expect(left.suggestion).toBeNull();
    if (row.stays) expect(left.edit).toMatchObject({ value: row.mine, by: "human" });
    else expect(left.edit).toBeNull();
  },
  60_000,
);

test.each(PAGES)(
  "$page: accepting Pea's value over a typed one sends it",
  async (row) => {
    const opened = await row.open();
    await covered(opened, row);
    await opened.people.review("person", row.path, "accept");
    const { plan, write } = await press(opened, "person");
    if (plan) expect(plan).toMatchObject(done);
    expect(write).toMatchObject(done);
    expect(write.suggestionsWaiting).toBeUndefined();
    expect(opened.sent()).toEqual(row.sends(row.peas));
  },
  60_000,
);

test.each(PAGES.flatMap((row) => (["person", "pea"] as const).map((by) => ({ ...row, by }))))(
  "$page: a Write by $by never sends Pea's unaccepted suggestion over nothing typed, and accepting sends it",
  async (row) => {
    const opened = await row.open();
    await opened.people.set("pea", row.path, row.peas);
    const waiting = await opened.people.cell(row.path);
    expect(waiting).toMatchObject({ edit: null, suggestion: { value: row.peas, by: "pea" } });

    const { write } = await press(opened, row.by);
    expect.soft(opened.sent()).toEqual(row.nothing);
    expect.soft(await opened.people.cell(row.path)).toEqual(waiting);
    if (write.state === "succeeded") expect.soft(write.suggestionsWaiting).toBe(1);

    await opened.people.review("person", row.path, "accept");
    const after = await press(opened, row.by);
    if (after.plan) expect(after.plan).toMatchObject(done);
    expect(after.write).toMatchObject(done);
    expect(after.write.suggestionsWaiting).toBeUndefined();
    expect(opened.sent()).toEqual(row.sends(row.peas));
  },
  60_000,
);

test.each(["person", "pea", "a page Pea opened"] as const)(
  "A value the person accepted from Pea, then covered by a new suggestion of hers, sends the accepted value and leaves the new suggestion waiting for %s",
  async (by) => {
    const opened = await openFans();
    const { people, held } = opened;
    await people.set("pea", FLOW, 150);
    await people.review("person", FLOW, "accept");
    await people.set("pea", FLOW, 170);
    const { plan, write } = await press(opened, by);
    expect.soft(plan).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
    expect.soft(write).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
    expect.soft(held.flow).toBe(150);
    expect(await people.cell(FLOW)).toMatchObject({
      edit: null,
      suggestion: { value: 170, by: "pea" },
    });
  },
  60_000,
);

test("One covered cell among several still writes the person's own edits and leaves the suggestion waiting", async () => {
  const opened = await openFans();
  const { people, held } = opened;
  await people.set("person", DROP, { inWg: 0.05 });
  await covered(opened, PAGES[0]!);
  const { plan, write } = await press(opened, "person");
  expect(plan).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(write).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(held.flow).toBe(120);
  expect(await people.cell(DROP)).toMatchObject({
    edit: null,
    suggestion: null,
  });
  expect(await people.cell(FLOW)).toMatchObject({
    edit: null,
    suggestion: { value: 150, by: "pea" },
  });
}, 60_000);

test("Pea's suggestion staged between the preview and the Write is refused as stale", async () => {
  const { people, held } = await openFans();
  await people.set("person", FLOW, 120);
  const plan = await people.act("person", "sheet.plan");
  expect(plan).toMatchObject(done);
  await people.set("pea", FLOW, 150);
  expect(await people.act("person", "sheet.apply", { previewRef: plan.id })).toMatchObject({
    state: "refused",
    code: "preview.stale",
  });
  expect(held.flow).toBe(80);
  expect(await people.cell(FLOW)).toMatchObject({
    edit: { value: 120, by: "human" },
    suggestion: { value: 150, by: "pea" },
  });
}, 60_000);

test("Pea's value equal to the typed one under it leaves nothing to choose", async () => {
  const opened = await openFans();
  const { people, held } = opened;
  await people.set("person", FLOW, 120);
  await people.set("pea", FLOW, 120);
  expect(await people.cell(FLOW)).toMatchObject({
    edit: { value: 120, by: "human" },
    suggestion: null,
  });
  const { plan, write } = await press(opened, "person");
  expect([plan, write]).toEqual([done, done]);
  expect(held.flow).toBe(120);
}, 60_000);

test("Several waiting suggestions are all counted on preview and receipt and stay waiting after writing the person's own edits", async () => {
  const opened = await openFans();
  const { people, held } = opened;
  await people.set("person", FLOW, 120);
  await people.set("person", DROP, { inWg: 0.05 });
  await people.set("pea", FLOW, 150);
  await people.set("pea", DROP, { inWg: 0.07 });
  const first = await press(opened, "person");
  expect(first.plan).toMatchObject({ state: "succeeded", suggestionsWaiting: 2 });
  expect(first.write).toMatchObject({ state: "succeeded", suggestionsWaiting: 2 });
  expect(held.flow).toBe(120);
  expect(await people.cell(FLOW)).toMatchObject({
    edit: null,
    suggestion: { value: 150, by: "pea" },
  });
  expect(await people.cell(DROP)).toMatchObject({
    edit: null,
    suggestion: { value: { inWg: 0.07 }, by: "pea" },
  });

  await people.review("person", FLOW, "accept");
  const second = await press(opened, "person");
  expect(second.plan).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(second.write).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(held.flow).toBe(150);

  await people.review("person", DROP, "reject");
  const third = await press(opened, "person");
  expect(third.write).toMatchObject(done);
  expect(third.write.suggestionsWaiting).toBeUndefined();
}, 60_000);

test("Pea withdraws its suggestion and stages it again, and its Write still never sends the suggestion", async () => {
  const opened = await openFans();
  await covered(opened, PAGES[0]!);
  await opened.people.patch("pea", [{ path: [...FLOW, "edit"], value: null }]);
  expect(await opened.people.cell(FLOW)).toMatchObject({
    edit: { value: 120, by: "human" },
    suggestion: null,
  });
  await opened.people.set("pea", FLOW, 150);
  const { write } = await press(opened, "pea");
  expect(write).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(opened.held.flow).toBe(120);
  expect(await opened.people.cell(FLOW)).toMatchObject({
    edit: null,
    suggestion: { value: 150, by: "pea" },
  });
}, 60_000);

test.each([
  { by: "person", plan: "a plan made before the conflict", code: "preview.stale" },
  { by: "pea", plan: "a plan made before the conflict", code: "preview.stale" },
  { by: "person", plan: "no plan", code: "preview.missing" },
  { by: "pea", plan: "no plan", code: "preview.missing" },
] as const)(
  "A Write sent straight by $by with $plan sends nothing and keeps both values",
  async ({ by, plan, code }) => {
    const { people, held } = await openFans();
    await people.set("person", FLOW, 120);
    const preview = plan !== "no plan" ? await people.act(by, "sheet.plan") : null;
    if (preview) expect(preview).toMatchObject(done);
    await people.set("pea", FLOW, 150);
    expect
      .soft(await people.act(by, "sheet.apply", preview?.id ? { previewRef: preview.id } : {}))
      .toMatchObject({ state: "refused", code });
    expect.soft(held.flow).toBe(80);
    expect(await people.cell(FLOW)).toMatchObject({
      edit: { value: 120, by: "human" },
      suggestion: { value: 150, by: "pea" },
    });
  },
  60_000,
);

test.each(["person", "pea"] as const)(
  "Pea's suggestion staged while a planned Write by %s reads Revit, before it is admitted, is refused as stale at the Write",
  async (by) => {
    const { people, held, during } = await openFans();
    await people.set("person", FLOW, 120);
    const plan = await people.act(by, "sheet.plan");
    expect(plan).toMatchObject(done);
    const asked: string[] = [];
    during.asked = async (key) => {
      if (asked.push(key) === 1) await people.set("pea", FLOW, 150);
    };
    const wrote = await people.act(by, "sheet.apply", { previewRef: plan.id });
    delete during.asked;
    expect.soft(asked).not.toContain("ducts.apply");
    expect.soft(wrote).toMatchObject({ state: "refused", code: "preview.stale" });
    expect.soft(held.flow).toBe(80);
    expect(await people.cell(FLOW)).toMatchObject({
      edit: { value: 120, by: "human" },
      suggestion: { value: 150, by: "pea" },
    });
  },
  60_000,
);

test("Pea reads the receipt of its Write through its tool, sends only the person's value, and leaves its suggestion waiting", async () => {
  const { people, pea, work, sent } = await openRooms();
  const name = ["name", KITCHEN];
  await people.set("person", name, "Kitchen 1");
  await people.set("pea", name, "Galley");
  const tools = await pea();
  const planned = await runAction(tools, "sheet.plan", { work: await work() });
  expect(planned.parsed).toMatchObject({
    status: "succeeded",
    result: { state: "succeeded", suggestionsWaiting: 1 },
  });
  const previewRef = (planned.parsed as { result?: { id?: string } })?.result?.id;
  const said = await runAction(tools, "sheet.apply", {
    work: await work(),
    ...(previewRef && { previewRef }),
  });
  expect(said.parsed).toMatchObject({
    status: "succeeded",
    result: { state: "succeeded", suggestionsWaiting: 1 },
  });
  expect(sent()).toEqual(["Kitchen 1"]);
  expect(await people.cell(name)).toMatchObject({
    edit: null,
    suggestion: { value: "Galley", by: "pea" },
  });
}, 60_000);
