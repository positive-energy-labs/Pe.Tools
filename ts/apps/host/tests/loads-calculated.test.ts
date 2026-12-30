import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decisionSubject } from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core";
import {
  CALCULATED_MARK,
  houseChoice,
  LOADS_CALCULATED,
  MANUAL_J_OPT_IN_ENV,
  NO_TABLES,
} from "@pe/loads/contract/calculated-loads";
import { IMPORTED_MARK, loadsSystemsReading } from "@pe/loads/contract/imported-report";
import { expect, it } from "vite-plus/test";
import { assemble } from "../../../products/loads/domain/src/assemble.ts";
import { tables } from "../../../products/loads/domain/src/made-up-tables.fixture.ts";
import {
  itWithManualJ,
  privatePath,
  readPrivate,
} from "../../../products/loads/domain/src/private-loads.fixture.ts";
import { rateHouse } from "../../../products/loads/domain/src/rate-house.ts";
import { house as twoRooms } from "../../../products/loads/domain/src/two-room-house.fixture.ts";
import { bootRooms, reportBytes, reportRow, reportSystem } from "./rooms-house-world.ts";

const house = {
  ...twoRooms,
  systems: twoRooms.systems.map((system) => ({ ...system, id: "31", name: "AHU-1" })),
  zones: twoRooms.zones.map((zone) => ({ ...zone, systemId: "31" })),
  ventilation: [],
};
const NO_HOUSE = "no Manual J house is chosen for this model";
const system = decisionSubject({ keyKind: "name", key: ["31"] });

let world: Awaited<ReturnType<typeof bootRooms>>;
let firm: string;
const inWorld = (run: () => Promise<void>) => async () => {
  const prev = process.env[MANUAL_J_OPT_IN_ENV];
  process.env[MANUAL_J_OPT_IN_ENV] = "1";
  world = await bootRooms({
    plans: [{ view: "view-1", level: "Level 1", name: "Level 1", rooms: ["Kitchen"] }],
  });
  firm = join(world.isolatedRoot, "shared-drive", "Software", "Pe.Tools");
  try {
    await world.chooseReport(
      file("made-up.r10", reportBytes([reportRow(1, "Kitchen", 120, 100)], [reportSystem(31, 1)])),
    );
    await run();
  } finally {
    if (prev === undefined) delete process.env[MANUAL_J_OPT_IN_ENV];
    else process.env[MANUAL_J_OPT_IN_ENV] = prev;
    await world.close();
  }
};

const file = (name: string, content: unknown) => {
  const path = join(world.isolatedRoot, name);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
};
const setTables = (manualJTables: string | null) => {
  mkdirSync(join(firm, "Settings"), { recursive: true });
  writeFileSync(join(firm, "Settings", "loads.json"), JSON.stringify({ manualJTables }));
};
const call = (path: string) => world.call(LOADS_CALCULATED, { path });
const refused = async (path: string) => {
  const read = await world.consume(LOADS_CALCULATED);
  if (read.ok) throw Error("loads.calculated answered");
  const answer = await call(path);
  expect(answer.status).toBe(422);
  expect(answer.text).toContain(JSON.stringify(read.reason).slice(1, -1));
  return read.reason;
};

it(
  "imports a report but refuses to calculate where the firm has no usable tables",
  inWorld(async () => {
    const path = file("made-up-house.json", house);
    const imported = await world.consume("loads.systems");
    expect(imported).toMatchObject({
      ok: true,
      facts: { origin: "imported", mark: IMPORTED_MARK },
    });
    expect(await refused(path)).toBe(NO_TABLES);
    setTables(null);
    expect(await refused(path)).toBe(NO_TABLES);

    const absent = join(world.isolatedRoot, "absent-tables.json");
    setTables(absent);
    expect(await refused(path)).toBe(
      `The Manual J tables file ${absent} cannot be read: no file is there`,
    );
    const wrong = file("wrong-tables.json", {
      ...tables,
      opaque: { ...tables.opaque, doorDifference: "made-up-secret" },
    });
    setTables(wrong);
    expect(await refused(path)).toBe(
      `The Manual J tables file ${wrong} is not in the expected form at opaque.doorDifference`,
    );
    const torn = file("torn-tables.json", "{");
    setTables(torn);
    expect(await refused(path)).toBe(`The Manual J tables file ${torn} is not a JSON object`);
  }),
);

it(
  "calculates a recorded house beside the imported report, and marks the two apart",
  inWorld(async () => {
    const path = file("made-up-house.json", house);
    const tablesText = JSON.stringify(tables);
    setTables(file("made-up-tables.json", tablesText));
    expect(await world.consume(LOADS_CALCULATED)).toEqual({ ok: false, reason: NO_HOUSE });
    const answer = await call(path);
    expect(answer.status, answer.text).toBe(200);
    const calculated = JSON.parse(answer.text);
    expect(calculated).toMatchObject({
      origin: "calculated",
      notice: "Not ACCA approved",
      mark: CALCULATED_MARK,
      tablesSha256: sha256Hex(Buffer.from(tablesText)),
      source: { fileName: "made-up-house.json", sha256: sha256Hex(readFileSync(path)) },
    });
    const recorded = await world.act("decisions.record", {
      decision: houseChoice(calculated.source, path),
      saw: [],
    });
    expect(recorded).toMatchObject({ state: "succeeded" });

    const read = await world.consume(LOADS_CALCULATED);
    const imported = await world.consume("loads.systems");
    if (!read.ok || !imported.ok) throw Error("a reading refused");
    const { reading: _reading, systems, ...facts } = calculated;
    expect(read.facts).toEqual(facts);
    expect(imported.facts).toMatchObject({ origin: "imported", mark: IMPORTED_MARK });
    const [ours, theirs] = [read, imported].map(({ rows }) => rows.get(system)!);
    expect(ours!.label).toBe("AHU-1 · Calculated (Manual J — not ACCA approved)");
    expect(theirs!.label).toBe("1 AHU-1");
    expect(ours!.values).toEqual(systems[0].values);

    const { total } = assemble(house, rateHouse(house, tables)).systems[0]!;
    const btuh = (value: number) => ({ value, unit: "Btu/h" });
    expect(ours!.values).toMatchObject({
      CalculatedHeatingLoad: btuh(total.heatingBtuh),
      CalculatedCoolingSensibleLoadAverage: btuh(total.sensibleBtuh),
      CalculatedCoolingLatentLoadAverage: btuh(total.latentBtuh),
      CalculatedPeakMethodForSystem: { value: false },
      SummerOutdoorDryBulb: { value: 95, unit: "°F" },
    });
    expect(total.heatingBtuh).toBeGreaterThan(0);
    expect(read.declaration).toEqual(imported.declaration);
    expect(Object.keys(theirs!.values).filter((field) => !(field in ours!.values))).toEqual([]);
    expect([...Object.keys(ours!.values), ...systems[0].missing].sort()).toEqual(
      Object.keys(loadsSystemsReading.fields).sort(),
    );
    expect(systems[0].missing).toContain("CalculatedCoolingSensibleLoadPeak");

    const held = readdirSync(world.project, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
    expect(held).toContain(JSON.stringify(house));
    expect(held.filter((text) => text.includes("wallDifference"))).toEqual([]);

    const incomplete = file("incomplete-house.json", { ...house, zones: [] });
    expect((await call(incomplete)).text).toContain("system-without-zones 31");
  }),
);

it(
  "lets a person set the tables file from Settings, for the firm only",
  inWorld(async () => {
    const path = file("made-up-tables.json", tables);
    const write = (tier: string) =>
      world.act("settings.tiers.write", {
        owner: "loads",
        tier,
        path: ["manualJTables"],
        value: path,
        expectedSha256: sha256Hex(readFileSync(join(firm, "Settings", "loads.json"))),
      });
    setTables(null);
    expect(await write("user")).not.toMatchObject({ state: "succeeded" });
    expect(await write("firm")).toMatchObject({ state: "succeeded" });
    expect(await world.consume(LOADS_CALCULATED)).toEqual({ ok: false, reason: NO_HOUSE });
  }),
);

itWithManualJ(
  "calculates a printed house with the firm's real tables, on this machine only",
  inWorld(async () => {
    setTables(privatePath("tables.json"));
    const printed = readPrivate("printed/smith.json") as { house: typeof house };
    const answer = await call(file("printed-house.json", printed.house));
    expect(answer.status).toBe(200);
    const { origin, systems } = JSON.parse(answer.text);
    expect(origin).toBe("calculated");
    expect(systems[0].values.CalculatedHeatingLoad.value > 0).toBe(true);
  }),
);
