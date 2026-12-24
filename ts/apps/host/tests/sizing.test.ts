import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { houseChoice } from "@pe/loads-contract/calculated-loads";
import { sizingDecision, type Sizing, type SizingUnit } from "@pe/sizing-contract/product";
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
const text = ({ says }: { says: SizingUnit["says"] }) =>
  says.map(({ title, text }) => [title, text].filter(Boolean).join(" ")).join("\n");
const cutSheet = () => world.file("made-up-cut-sheet.txt", "Model MX-24. Made-up capacities.");
const CAPACITY = {
  model: "MX-24",
  sensible: 19_000,
  latent: 1_500,
  heating: 26_000,
  outdoorDb: 95,
  sourcePage: 3,
};

it("lists placed units with their systems, names what is missing, and never passes a unit without limits", async () => {
  await boot();
  let sizing = await world.read();
  expect(sizing.report).toMatchObject({ origin: "imported", mark: "Imported (RHVAC)" });
  expect(sizing.units.map(({ name }) => name)).toEqual(["AHU-1", "HEAD-7"]);
  expect(sizing.units[0]!.proposed).toEqual({
    role: "indoor",
    systems: [{ id: id(31), label: "1 AHU-1" }],
  });
  expect(text(sizing.systems[1]!)).toBe(
    "No unit matched. System 2 AHU-2 needs 18,000 sensible, 2,000 latent and 24,000 heating Btu/h.",
  );

  expect(await world.match("HEAD-7", [id(32)])).toMatchObject({ state: "succeeded" });
  await world.stage("HEAD-7", { ...CAPACITY, sourcePage: null });
  const head = await world.unit("HEAD-7");
  expect(line(head, "totalCooling")).toMatchObject({ percent: 103, short: null, limit: null });
  expect(line(head, "latent")).toMatchObject({ percent: 75, short: 500, limit: null });
  expect(head.lines.map(({ limit }) => limit)).toEqual([null, null, null, null]);
  expect(head.state).toBe("Latent short by 500");
  expect(head.refusal).toBe("Missing: Cut sheet file, Cut sheet page.");
  expect(text(head)).toContain(
    "Needs a source. Attach the cut sheet page these capacities came from.",
  );
  const refused = await world.select("HEAD-7");
  expect(refused.error).toContain("Missing: Cut sheet file, Cut sheet page.");
  expect(await world.match("AHU-1", [id(31), id(32)], "outdoor")).toMatchObject({
    state: "succeeded",
  });
  const outdoor = await world.unit("AHU-1");
  expect(line(outdoor, "sensible")).toMatchObject({ load: 36_000, capacity: null, percent: null });
  expect(text(outdoor)).toContain(
    "Outdoor load is incomplete. 1 of 2 connected systems has no unit matched.",
  );
  expect(text(outdoor)).toContain("Sum of 2 systems. They may not peak at the same time.");
  sizing = await world.read();
  expect(sizing.units.every(({ recorded }) => recorded === null)).toBe(true);
}, 60_000);

it("keeps a recorded choice through a revised report and a room that leaves, until someone keeps or withdraws it", async () => {
  await boot();
  await world.matchRoom("Kitchen", 1);
  await world.matchRoom("Hall", 2);
  expect(await world.match("AHU-1", [id(31)])).toMatchObject({ state: "succeeded" });
  await world.stage("AHU-1", { ...CAPACITY, sourcePath: cutSheet() });
  const { subject, against } = await world.unit("AHU-1");
  expect(against).toEqual({
    sensible: 18_000,
    latent: 2_000,
    heating: 24_000,
    totalCooling: 20_000,
  });
  const stale = await world.act("sizing.select", {
    unit: subject,
    against: { ...against, sensible: 17_000 },
    saw: [],
  });
  expect(stale.error).toContain("Sensible is now 18000 Btu/h. Look again, then record.");
  expect(await world.select("AHU-1", "Fits the closet")).toMatchObject({ state: "succeeded" });

  let unit = await world.unit("AHU-1");
  expect(unit).toMatchObject({
    review: { state: "unchanged" },
    choice: { staged: {}, source: { label: "made-up-cut-sheet.txt", page: 3 } },
    recorded: { model: "MX-24", against, why: "Fits the closet", recordedBy: "ana@firm" },
  });
  expect(unit.rooms).toEqual(["Kitchen", "Hall"]);

  const kept = unit.recorded!.sha256;
  await world.report("revised.r10", world.ROOMS, [
    reportSystem(31, 1, { ...LOADS, CalculatedCoolingSensibleLoadAverage: 20_000 }),
    reportSystem(32, 2, LOADS),
  ]);
  unit = await world.unit("AHU-1");
  expect(unit.review).toMatchObject({
    state: "changed",
    changes: [
      { field: "average sensible load", recorded: { value: 18_000 }, current: { value: 20_000 } },
    ],
  });
  expect(unit.recorded).toMatchObject({ sha256: kept, against });
  expect(line(unit, "sensible")).toMatchObject({ recorded: 18_000, load: 20_000, short: 1_000 });

  expect(await world.select("AHU-1", "Kept")).toMatchObject({ state: "succeeded" });
  unit = await world.unit("AHU-1");
  expect(unit.review).toEqual({ state: "unchanged" });
  expect(unit.recorded).toMatchObject({ against: { sensible: 20_000 }, model: "MX-24" });
  expect(unit.recorded!.sha256).not.toBe(kept);

  await world.matchRoom("Hall", null);
  unit = await world.unit("AHU-1");
  expect(unit.review).toMatchObject({
    state: "changed",
    changes: [{ label: "Hall", field: "covered", recorded: { value: true } }],
  });

  await world.act("sizing.override", {
    unit: subject,
    load: "latent",
    value: 1_200,
    why: "Made-up reason",
    saw: [],
  });
  unit = await world.unit("AHU-1");
  expect(line(unit, "latent")).toMatchObject({ load: 1_200, printed: 2_000, short: null });

  const withdrawn = await world.act("decisions.record", {
    decision: {
      kind: "withdrawal",
      key: sizingDecision("selection", subject),
      label: "Equipment for AHU-1",
      why: "",
    },
    saw: unit.selectionSaw,
  });
  expect(withdrawn.error).toBe("");
  expect((await world.unit("AHU-1")).recorded).toBeNull();
}, 90_000);

it("says why it cannot check when the report cannot be read, and still shows the recorded choice", async () => {
  let refusal: string | null = null;
  await boot({ refusal: () => refusal });
  await world.match("AHU-1", [id(31)]);
  await world.stage("AHU-1", { ...CAPACITY, sourcePath: cutSheet() });
  await world.select("AHU-1");
  refusal = "The made-up reader is not installed";
  await world.report("newer.r10", [...world.ROOMS, reportRow(3, "Attic", 10, 10)]);
  const sizing = await world.read();
  expect(text(sizing)).toContain("This computer can't read the load report.");
  expect(text(sizing)).toContain(refusal);
  const unit = sizing.units[0]!;
  expect(unit).toMatchObject({ review: { state: "cant-check" }, recorded: { model: "MX-24" } });
  expect(line(unit, "sensible")).toMatchObject({ load: null, recorded: 18_000 });
}, 60_000);

it("keeps imported and calculated loads apart, and applies the firm's credit and limits", async () => {
  await boot({
    systems: [
      reportSystem(31, 1, {
        ...LOADS,
        CalculatedCoolingLatentLoadAverage: 1_700,
        MiscellaneousReturnLatentGain: -500,
      }),
    ],
  });
  const settings = join(world.isolatedRoot, "shared-drive", "Software", "Pe.Tools", "Settings");
  mkdirSync(settings, { recursive: true });
  const set = (name: string, value: object) =>
    writeFileSync(join(settings, `${name}.json`), JSON.stringify(value));
  set("loads", { manualJTables: world.file("tables.json", JSON.stringify(tables)) });
  const path = world.file(
    "made-up-house.json",
    JSON.stringify({
      ...twoRooms,
      systems: twoRooms.systems.map((system) => ({ ...system, id: "31", name: "AHU-1" })),
      zones: twoRooms.zones.map((zone) => ({ ...zone, systemId: "31" })),
      ventilation: [],
    }),
  );
  const { source } = JSON.parse((await world.call("loads.calculated", { path })).text);
  await world.act("decisions.record", { decision: houseChoice(source, path), saw: [] });
  await world.match("AHU-1", [id(31)]);
  await world.stage("AHU-1", CAPACITY);

  let sizing = await world.read();
  expect(sizing.report.mark).toBe("Imported (RHVAC)");
  expect(sizing.units[0]!.calculated).toMatchObject({
    label: "Calculated (Manual J — not ACCA approved)",
  });
  expect(line(sizing.units[0]!, "sensible").load).toBe(18_000);
  expect(line(sizing.units[0]!, "latent").load).toBe(1_700);
  expect(text(sizing.units[0]!)).toContain(
    "The report includes a 500 Btu/h return-air latent credit someone typed. Unconfirmed by firm engineer.",
  );

  set("sizing", {
    returnAirLatentCredit: true,
    limits: { sensible: { low: 95, high: 120 }, heating: { low: 90 } },
  });
  await world.documentChanged(2);
  await expect
    .poll(async () => (await world.read()).settings.returnAirLatentCredit, { timeout: 10_000 })
    .toBe(true);
  sizing = await world.read();
  expect(line(sizing.units[0]!, "latent").load).toBe(1_700 + 500 - (1_700 - 1_400 + 500) / 2);
  expect(sizing.units[0]!.lines.map(({ limit }) => limit)).toEqual(["within", null, null, null]);
  expect(text(sizing.units[0]!)).toContain("in place of the 500 typed in the report.");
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
      input: { edits },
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
  expect(asked).toMatchObject({
    match: { staged: "pea" },
    missing: [
      "Model",
      "Sensible capacity",
      "Latent capacity",
      "Heating capacity",
      "Cut sheet file",
      "Cut sheet page",
    ],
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
    missing: [],
    recorded: null,
    choice: { model: "MX-24", staged: { model: "pea", latent: "pea", sourcePath: "pea" } },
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
