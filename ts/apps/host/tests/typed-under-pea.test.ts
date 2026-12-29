import { expect, test } from "vite-plus/test";
import { FAN, TERMINAL } from "./fans-put-back-world.ts";
import { DOC_KEY, SESSION_ID } from "./action-host.ts";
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
  "$page: a Write by $by is refused while Pea's suggestion waits over a typed one",
  async (row) => {
    const opened = await row.open();
    const slot = await covered(opened, row);

    const { plan, write } = await press(opened, row.by);
    if (plan) expect.soft(plan).toMatchObject(done);
    expect.soft(write).toMatchObject({ state: "refused", code: "work.suggestions-waiting" });
    expect.soft(opened.sent()).toEqual(row.nothing);
    expect.soft(await opened.people.cell(row.path)).toEqual(slot);
  },
  60_000,
);

test.each(PAGES)(
  "$page: the person types the value again, and it is sent",
  async (row) => {
    const opened = await row.open();
    await covered(opened, row);
    await opened.people.set("person", row.path, row.mine);
    const { plan, write } = await press(opened, "person");
    if (plan) expect(plan).toMatchObject(done);
    expect(write).toMatchObject(done);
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
    expect(opened.sent()).toEqual(row.sends(row.peas));
  },
  60_000,
);

test.each(PAGES.flatMap((row) => (["person", "pea"] as const).map((by) => ({ ...row, by }))))(
  "$page: a Write by $by is refused while Pea's suggestion waits over nothing typed, and accepting sends it",
  async (row) => {
    const opened = await row.open();
    await opened.people.set("pea", row.path, row.peas);
    const waiting = await opened.people.cell(row.path);
    expect(waiting).toMatchObject({ edit: null, suggestion: { value: row.peas, by: "pea" } });

    const { write } = await press(opened, row.by);
    expect.soft(write).toMatchObject({ state: "refused", code: "work.suggestions-waiting" });
    expect.soft(opened.sent()).toEqual(row.nothing);
    expect.soft(await opened.people.cell(row.path)).toEqual(waiting);

    await opened.people.review("person", row.path, "accept");
    const after = await press(opened, row.by);
    if (after.plan) expect(after.plan).toMatchObject(done);
    expect(after.write).toMatchObject(done);
    expect(opened.sent()).toEqual(row.sends(row.peas));
  },
  60_000,
);

test.each(["person", "pea", "a page Pea opened"] as const)(
  "A value the person accepted from Pea, then covered by a new suggestion of hers, is refused to %s",
  async (by) => {
    const opened = await openFans();
    const { people, held } = opened;
    await people.set("pea", FLOW, 150);
    await people.review("person", FLOW, "accept");
    await people.set("pea", FLOW, 170);
    const { plan, write } = await press(opened, by);
    expect.soft(plan).toMatchObject(done);
    expect.soft(write).toMatchObject({ state: "refused", code: "work.suggestions-waiting" });
    expect.soft(held.flow).toBe(80);
    expect(await people.cell(FLOW)).toMatchObject({
      edit: { value: 150, by: "pea", acceptedBy: "human" },
      suggestion: { value: 170, by: "pea" },
    });
  },
  60_000,
);

test("One covered cell among several stops the whole Write", async () => {
  const opened = await openFans();
  const { people, held } = opened;
  await people.set("person", DROP, { inWg: 0.05 });
  await covered(opened, PAGES[0]!);
  const { plan, write } = await press(opened, "person");
  expect(plan).toMatchObject(done);
  expect(write).toMatchObject({ state: "refused", code: "work.suggestions-waiting" });
  expect(held.flow).toBe(80);
  expect(await people.cell(DROP)).toMatchObject({
    edit: { value: { inWg: 0.05 }, by: "human" },
    suggestion: null,
  });
  expect(await people.cell(FLOW)).toMatchObject({
    edit: { value: 120, by: "human" },
    suggestion: { value: 150, by: "pea" },
  });
}, 60_000);

test("Pea's suggestion staged between the preview and the Write is not sent", async () => {
  const { people, held } = await openFans();
  await people.set("person", FLOW, 120);
  const plan = await people.act("person", "sheet.plan");
  expect(plan).toMatchObject(done);
  await people.set("pea", FLOW, 150);
  expect(await people.act("person", "sheet.apply", { previewRef: plan.id })).toMatchObject({
    state: "refused",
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

test("Several waiting suggestions all stop the Write until each is resolved", async () => {
  const opened = await openFans();
  const { people, held } = opened;
  await people.set("person", FLOW, 120);
  await people.set("person", DROP, { inWg: 0.05 });
  await people.set("pea", FLOW, 150);
  await people.set("pea", DROP, { inWg: 0.07 });
  const first = await press(opened, "person");
  expect(first.write).toMatchObject({ state: "refused", code: "work.suggestions-waiting" });
  expect(first.write.error).toContain("2 values");
  expect(held.flow).toBe(80);

  await people.review("person", FLOW, "reject");
  const second = await press(opened, "person");
  expect(second.write).toMatchObject({ state: "refused", code: "work.suggestions-waiting" });
  expect(held.flow).toBe(80);

  await people.review("person", DROP, "reject");
  const third = await press(opened, "person");
  expect(third.write).toMatchObject(done);
  expect(held.flow).toBe(120);
}, 60_000);

test("Pea withdraws its suggestion and stages it again, and its Write is still refused", async () => {
  const opened = await openFans();
  await covered(opened, PAGES[0]!);
  await opened.people.patch("pea", [{ path: [...FLOW, "edit"], value: null }]);
  expect(await opened.people.cell(FLOW)).toMatchObject({
    edit: { value: 120, by: "human" },
    suggestion: null,
  });
  await opened.people.set("pea", FLOW, 150);
  const { write } = await press(opened, "pea");
  expect(write).toMatchObject({ state: "refused", code: "work.suggestions-waiting" });
  expect(opened.held.flow).toBe(80);
  expect(await opened.people.cell(FLOW)).toMatchObject({
    edit: { value: 120, by: "human" },
    suggestion: { value: 150, by: "pea" },
  });
}, 60_000);

test.each([
  { by: "person", plan: "a plan made before the conflict", code: "work.suggestions-waiting" },
  { by: "pea", plan: "a plan made before the conflict", code: "work.suggestions-waiting" },
  { by: "person", plan: "no plan", code: "work.suggestions-waiting" },
  { by: "pea", plan: "no plan", code: "work.suggestions-waiting" },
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
  "Pea's suggestion staged while a planned Write by %s reads Revit, before it is admitted, is refused at the Write",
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
    expect.soft(wrote).toMatchObject({ state: "refused", code: "work.suggestions-waiting" });
    expect.soft(held.flow).toBe(80);
    expect(await people.cell(FLOW)).toMatchObject({
      edit: { value: 120, by: "human" },
      suggestion: { value: 150, by: "pea" },
    });
  },
  60_000,
);

test("Pea reads the refusal of its own Write through its tool, and leaves its suggestion", async () => {
  const { people, pea, work, sent } = await openRooms();
  const name = ["name", KITCHEN];
  await people.set("person", name, "Kitchen 1");
  await people.set("pea", name, "Galley");
  const tools = await pea();
  const planned = await tools.callTool("pe_do", {
    key: "op:sheet.plan",
    documentKey: DOC_KEY,
    session: SESSION_ID,
    input: { work: await work() },
  });
  const previewRef = (planned.parsed as { result?: { id?: string } })?.result?.id;
  const said = await tools.callTool("pe_do", {
    key: "op:sheet.apply",
    documentKey: DOC_KEY,
    session: SESSION_ID,
    input: { work: await work(), ...(previewRef && { previewRef }) },
  });
  expect(said.text).toContain("work.suggestions-waiting");
  expect(said.text).toContain("Pea suggested 1 value that nobody has reviewed");
  expect(said.text).toContain("A person accepts or rejects them on route:rooms");
  expect(sent()).toEqual([]);
  expect(await people.cell(name)).toMatchObject({
    edit: { value: "Kitchen 1", by: "human" },
    suggestion: { value: "Galley", by: "pea" },
  });
}, 60_000);
