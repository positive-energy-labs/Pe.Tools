import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { houseChoice, MANUAL_J_OPT_IN_ENV } from "@pe/loads/contract/calculated-loads";
import { sizingDecision, type Finding, type Sizing, type SizingUnit } from "@pe/sizing/product";
import { afterEach, expect, it } from "vite-plus/test";
import { tables } from "../../../products/loads/domain/src/made-up-tables.fixture.ts";
import { house as twoRooms } from "../../../products/loads/domain/src/two-room-house.fixture.ts";
import { DOC_KEY, SESSION_ID } from "./action-host.ts";
import { reportRow, reportSystem } from "./rooms-house-world.ts";
import { bootSizing, id, LOADS } from "./sizing-world.ts";

let world: Awaited<ReturnType<typeof bootSizing>>;
afterEach(() => world.close());
const boot = async (over: Partial<Parameters<typeof bootSizing>[0]> = {}) =>
  (world = await bootSizing({
    placed: [
      { id: "unit-a", mark: "AHU-1", family: "Made Up Air Handler" },
      { id: "unit-b", mark: "HEAD-7", family: "Made Up Ductless Head" },
    ],
    ...over,
  }));
const line = (unit: SizingUnit, name: string) => unit.lines.find((each) => each.line === name)!;
const text = ({ findings }: { findings: readonly Finding[] }) =>
  findings.map(({ title, text }) => [title, text].filter(Boolean).join(" ")).join("\n");
const cutSheet = (content = "Model MX-24. Made-up capacities.") =>
  world.file("made-up-cut-sheet.txt", content);
const setFirm = (name: string, json: string) => {
  const settings = join(world.isolatedRoot, "shared-drive", "Software", "Pe.Tools", "Settings");
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, `${name}.json`), json);
};
const CAPACITY = {
  model: "MX-24",
  sensible: 19_000,
  latent: 1_500,
  heating: 26_000,
  outdoorDb: 95,
  sourcePage: 3,
};

it("reads units, systems, limits and both kinds of load, and says what each unit needs next", async () => {
  const prevManualJ = process.env[MANUAL_J_OPT_IN_ENV];
  process.env[MANUAL_J_OPT_IN_ENV] = "1";
  try {
    await boot({
      systems: [
        reportSystem(31, 1, {
          ...LOADS,
          CalculatedCoolingLatentLoadAverage: 1_700,
          MiscellaneousReturnLatentGain: -500,
        }),
        reportSystem(32, 2, LOADS),
      ],
    });
    const path = world.file(
      "made-up-house.json",
      JSON.stringify({
        ...twoRooms,
        systems: twoRooms.systems.map((system) => ({ ...system, id: "31", name: "AHU-1" })),
        zones: twoRooms.zones.map((zone) => ({ ...zone, systemId: "31" })),
        ventilation: [],
      }),
    );
    setFirm(
      "loads",
      JSON.stringify({ manualJTables: world.file("t.json", JSON.stringify(tables)) }),
    );
    const { source } = JSON.parse((await world.call("loads.calculated", { path })).text);
    await world.act("decisions.record", { decision: houseChoice(source, path), saw: [] });

    let sizing = await world.read();
    expect(sizing.report).toMatchObject({ origin: "imported", mark: "Imported (RHVAC)" });
    expect(sizing.units.map(({ name, state }) => [name, state])).toEqual([
      ["AHU-1", "No system matched"],
      ["HEAD-7", "No system matched"],
    ]);
    expect(sizing.units[0]!.proposed).toEqual({
      role: "indoor",
      systems: [{ id: id(31), label: "1 AHU-1" }],
    });
    expect(sizing.systems.map(({ state }) => state)).toEqual([
      "No unit matched",
      "No unit matched",
    ]);

    await world.match("HEAD-7", [id(32)]);
    await world.match("AHU-1", [id(31), id(32)], "outdoor");
    const outdoor = await world.unit("AHU-1");
    expect(line(outdoor, "sensible")).toMatchObject({
      load: 36_000,
      capacity: null,
      percent: null,
    });
    expect(text(outdoor)).toContain("1 of 2 connected systems has no unit matched.");

    await world.match("AHU-1", [id(31)]);
    await world.stage("AHU-1", CAPACITY);
    setFirm(
      "sizing",
      JSON.stringify({ limits: { sensible: { low: 95, high: 120 }, heating: { low: 90 } } }),
    );
    await world.documentChanged(2);
    await expect
      .poll(async () => (await world.read()).settings.limits.sensible.low, { timeout: 10_000 })
      .toBe(95);
    sizing = await world.read();
    const unit = sizing.units[0]!;
    expect(sizing.systems.map(({ state }) => state)).toEqual([null, null]);
    expect(unit.lines.map(({ limit }) => limit)).toEqual(["within", null, null, null]);
    expect(line(unit, "latent").load).toBe(1_700);
    expect(text(unit)).toContain("a 500 Btu/h return-air latent credit someone typed");
    expect(unit.calculated).toMatchObject({ label: "Calculated (Manual J — not ACCA approved)" });
    expect(unit).toMatchObject({ state: "Latent short by 200", recorded: null });
    expect((await world.select("AHU-1")).error).toContain(unit.refusal);
    expect(unit.refusal).toContain("Missing: Cut sheet file.");
  } finally {
    if (prevManualJ === undefined) delete process.env[MANUAL_J_OPT_IN_ENV];
    else process.env[MANUAL_J_OPT_IN_ENV] = prevManualJ;
  }
}, 90_000);

it("records a choice, keeps it, and names what changed until someone keeps or withdraws it", async () => {
  await boot();
  await world.matchRoom("Kitchen", 1);
  await world.matchRoom("Hall", 2);
  await world.match("AHU-1", [id(31)]);
  await world.stage("AHU-1", { ...CAPACITY, latent: 2_100, sourcePath: cutSheet() });
  const { subject, against } = await world.unit("AHU-1");
  const stale = await world.act("sizing.select", {
    unit: subject,
    against: { ...against, sensible: 17_000 },
    saw: [],
  });
  expect(stale.error).toContain("Sensible is now 18000 Btu/h. Look again, then record.");
  expect(await world.select("AHU-1", "Fits the closet")).toMatchObject({ state: "succeeded" });
  const first = await world.unit("AHU-1");
  expect(first).toMatchObject({
    state: "Recorded",
    rooms: ["Kitchen", "Hall"],
    choice: { staged: {}, values: { sourcePath: "made-up-cut-sheet.txt", sourcePage: 3 } },
    recorded: { model: "MX-24", against, why: "Fits the closet", recordedBy: "ana@firm" },
  });
  expect((await world.select("AHU-1")).error).toContain("This choice is already recorded.");
  const state = async () => (await world.unit("AHU-1")).state;

  await world.matchRoom("Hall", null);
  expect(await state()).toBe("Room list changed");
  await world.matchRoom("Hall", 2);
  expect(await state()).toBe("Recorded");

  await world.match("AHU-1", [id(32)]);
  expect(await state()).toBe("Match changed");
  await world.match("AHU-1", [id(31)]);
  expect(await state()).toBe("Recorded");

  const own = { unit: subject, load: "latent", why: "Made-up reason" };
  await world.act("sizing.override", { ...own, value: 1_200, saw: [] });
  const set = await world.unit("AHU-1");
  expect(set.state).toBe("Set load changed");
  expect(line(set, "latent")).toMatchObject({ load: 1_200, printed: 2_000, short: null });
  const withdraw = async (of: Parameters<typeof sizingDecision>, saw: readonly string[]) =>
    world.act("decisions.record", {
      decision: { kind: "withdrawal", key: sizingDecision(...of), label: "AHU-1", why: "" },
      saw,
    });
  await withdraw(["override", subject, "latent"], line(set, "latent").overrideSaw);
  expect(await state()).toBe("Recorded");

  await world.report("revised.r10", world.ROOMS, [
    reportSystem(31, 1, { ...LOADS, CalculatedCoolingSensibleLoadAverage: 20_000 }),
    reportSystem(32, 2, LOADS),
  ]);
  const revised = await world.unit("AHU-1");
  expect(revised.state).toBe("Report changed");
  expect(text(revised)).toContain("average sensible load: 18,000 → 20,000");
  expect(revised.recorded).toEqual(first.recorded);
  expect(line(revised, "sensible")).toMatchObject({ recorded: 18_000, load: 20_000, short: 1_000 });

  expect(await world.select("AHU-1", "Kept")).toMatchObject({ state: "succeeded" });
  const kept = await world.unit("AHU-1");
  expect(kept).toMatchObject({
    state: "Sensible short by 1,000",
    recorded: {
      against: { sensible: 20_000 },
      model: "MX-24",
      citations: [first.recorded!.citations[0], { label: "revised.r10" }],
    },
  });
  await withdraw(["selection", subject], kept.selectionSaw);
  expect((await world.unit("AHU-1")).recorded).toBeNull();
}, 120_000);

it("knows the recorded cut sheet by its contents and never stores where it was", async () => {
  await boot();
  await world.match("AHU-1", [id(31)]);
  const sourcePath = cutSheet();
  await world.stage("AHU-1", { ...CAPACITY, latent: 2_100, sourcePath });
  await world.select("AHU-1");
  const stored = readdirSync(world.project, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
  expect
    .soft(stored.filter((file) => file.includes("MX-24") && file.includes("against")))
    .toHaveLength(1);
  expect.soft(stored.filter((file) => file.includes(world.isolatedRoot))).toEqual([]);

  const settled = {
    state: "Recorded",
    choice: { staged: {}, values: { sourcePath: "made-up-cut-sheet.txt", sourcePage: 3 } },
  };
  const copy = world.file("a-copy.txt", readFileSync(sourcePath, "utf8"));
  await world.stage("AHU-1", { sourcePath: copy });
  const same = await world.unit("AHU-1");
  expect.soft(same).toMatchObject(settled);
  expect.soft(same.choice.staged).toEqual({});

  await world.stage("AHU-1", { sourcePath });
  renameSync(sourcePath, `${sourcePath}.moved`);
  await world.stage("AHU-1", { sourcePath });
  expect.soft(await world.unit("AHU-1")).toMatchObject(settled);

  cutSheet("Model MX-24, revised. Made-up capacities.");
  await world.stage("AHU-1", { sourcePath });
  const revised = await world.unit("AHU-1");
  expect.soft(revised.state).toBe("Not recorded");
  expect.soft(revised.choice.staged).toEqual({ sourcePath: "human" });
  expect(await world.select("AHU-1")).toMatchObject({ state: "succeeded" });
  const again = (await world.unit("AHU-1")).recorded!;
  expect(again.citations[0]!.sha256).not.toBe(same.recorded!.citations[0]!.sha256);

  await world.stage("AHU-1", { sourcePath: null, sourcePage: null, sensible: 19_500 });
  expect(await world.select("AHU-1")).toMatchObject({ state: "succeeded" });
  expect((await world.unit("AHU-1")).recorded!.citations[0]).toEqual(again.citations[0]);
}, 90_000);

it("shows a recorded choice, never as recorded, while the report or the settings cannot be read", async () => {
  let refusal: string | null = null;
  await boot({ refusal: () => refusal });
  await world.match("AHU-1", [id(31)]);
  await world.stage("AHU-1", { ...CAPACITY, latent: 2_100, sourcePath: cutSheet() });
  await world.select("AHU-1");
  setFirm("sizing", "{ not json");
  await world.documentChanged(2);
  await expect
    .poll(async () => (await world.unit("AHU-1")).state, { timeout: 10_000 })
    .toBe("Can't read settings");
  setFirm("sizing", "{}");
  refusal = "The made-up reader is not installed";
  await world.report("newer.r10", [...world.ROOMS, reportRow(3, "Attic", 10, 10)]);
  await world.documentChanged(3);
  await expect
    .poll(async () => (await world.unit("AHU-1")).state, { timeout: 10_000 })
    .toBe("Can't read the report");
  const sizing = await world.read();
  expect(text(sizing)).toContain(`This computer can't read the load report.`);
  expect(text(sizing)).toContain(refusal);
  expect(sizing.units[0]!.recorded).toMatchObject({ model: "MX-24" });
  expect(line(sizing.units[0]!, "sensible")).toMatchObject({ load: null, recorded: 18_000 });
}, 90_000);

it("lets Pea match a unit, stops it without a cut sheet, and leaves its staged choice for a person", async () => {
  await boot();
  const pea = await world.pea();
  const on = { documentKey: DOC_KEY, session: SESSION_ID };
  let calls = 0;
  const call = async (tool: string, input: Record<string, unknown>) => {
    calls += 1;
    const answer = await pea.callTool(tool, input);
    expect(answer.parsed, answer.text).toMatchObject({ ok: true });
    return answer.parsed.result as any;
  };
  const cell = (name: string, value: unknown) => ({
    target: { at: "cell", product: "sizing", cell: name, subject: "UniqueId:unit-b" },
    value,
  });

  const units = async (): Promise<Sizing> =>
    (
      await call("pe_read", {
        key: "route:reads.value",
        input: { read: "sizing.units", args: { target: DOC_KEY } },
      })
    ).value;
  const edit = (revision: number, edits: object[]) =>
    call("pe_do", {
      key: "route:sizing.edit",
      ...on,
      expectedRevision: revision,
      input: { edits, asked: true },
    });

  const sheet = await call("pe_read", { key: "route:sizing", ...on });
  expect(sheet.peaMay).toBe("stage");
  let sizing = await units();
  const { id: systemId, label } = sizing.systems[1]!;
  await edit(sizing.work.revision, [
    cell("match", { role: "indoor", systems: [{ id: systemId, label }] }),
  ]);
  sizing = await units();
  const asked = sizing.units.find(({ name }) => name === "HEAD-7")!;
  expect(text(asked)).toContain("Missing: Sensible capacity, Latent capacity, Heating capacity.");
  expect(asked).toMatchObject({
    match: { staged: "pea" },
    refusal: "The match is staged. Record the match first.",
    against: { sensible: 18_000, latent: 2_000, heating: 24_000 },
  });
  expect(calls).toBe(4);

  await edit(
    sizing.work.revision,
    Object.entries({ ...CAPACITY, sourcePath: cutSheet() }).map(([name, value]) =>
      cell(name, value),
    ),
  );
  sizing = await units();
  expect(calls).toBe(6);
  const staged = sizing.units.find(({ name }) => name === "HEAD-7")!;
  expect(staged).toMatchObject({
    recorded: null,
    choice: {
      values: { model: "MX-24" },
      staged: { model: "pea", latent: "pea", sourcePath: "pea" },
    },
    refusal: "The match is staged. Record the match first.",
  });
  expect(line(staged, "latent").short).toBe(500);

  expect(await world.match("HEAD-7", [id(32)])).toMatchObject({ state: "succeeded" });
  await world.stage("HEAD-7", { sourcePath: null });
  const { against } = await world.unit("HEAD-7");
  const early = await pea.callTool("pe_do", {
    key: sheet.graph.verbs["sizing.select"].key,
    ...on,
    input: { unit: staged.subject, against, saw: [], work: await world.work("sizing") },
  });
  expect(early.text).toContain("Missing: Cut sheet file");
  expect((await world.unit("HEAD-7")).recorded).toBeNull();
}, 90_000);
