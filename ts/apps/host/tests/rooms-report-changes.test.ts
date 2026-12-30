import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@pe/host-core";
import {
  CALCULATED_MARK,
  houseChoice,
  MANUAL_J_OPT_IN_ENV,
  NO_TABLES,
} from "@pe/loads/contract/calculated-loads";
import { IMPORTED_MARK } from "@pe/loads/contract/imported-report";
import { expect, test } from "vite-plus/test";
import { tables } from "../../../products/loads/domain/src/made-up-tables.fixture.ts";
import { house as madeUpHouse } from "../../../products/loads/domain/src/two-room-house.fixture.ts";
import { bootRooms, reportBytes, reportRow, reportSystem } from "./rooms-house-world.ts";

const id = (n: number) => `name:["${n}"]`;
const boot = () =>
  bootRooms({
    plans: [{ view: "plan-1", level: "Level 1", name: "Level 1", rooms: ["Kitchen", "Hall"] }],
  });

test("Report changes compares the report an accepted airflow rests on with the one in use, until each room is accepted again", async () => {
  const host = await boot();
  const path = join(host.isolatedRoot, "made-up.r10");
  const choose = async (rows: object[]) => {
    writeFileSync(path, reportBytes(rows));
    return host.chooseReport(path);
  };
  const room = async (name: string) => (await host.house()).rooms.find((row) => row.name === name)!;
  const accept = async (name: string) => {
    const { report } = await host.house();
    const { subject, offer, cfmSaw } = await room(name);
    return host.act("rooms.accept-cfm", {
      room: subject,
      report: report.sha256,
      cfm: offer!.CFMSupplyActual,
      saw: cfmSaw,
    });
  };
  const changes = () => host.value("rooms.report-changes");
  try {
    const first = await choose([
      reportRow(1, "Kitchen", 120, 150),
      reportRow(2, "Hall", 40, 30),
      reportRow(3, "Attic", 15, 10),
    ]);
    for (const [name, n] of [
      ["Kitchen", 1],
      ["Hall", 2],
    ] as const) {
      const { subject, matchSaw } = await room(name);
      await host.act("rooms.match", { room: subject, parts: [{ id: id(n) }], saw: matchSaw });
      expect(await accept(name)).toMatchObject({ state: "succeeded" });
    }
    expect(await changes()).toEqual({ fileName: "made-up.r10", sha256: first, earlier: [] });

    const second = await choose([
      reportRow(1, "Kitchen", 135, 150, 2),
      reportRow(2, "Hall", 40, 30),
      reportRow(4, "Loft", 60, 55),
    ]);
    const cfm = (value: number) => ({ value, unit: "cfm" });
    const about = (label: string) => ({ label, was: label, fields: [] });
    const [kitchen, hall] = [await room("Kitchen"), await room("Hall")];
    const revision = {
      fileName: "made-up.r10",
      sha256: first,
      error: null,
      changes: [
        {
          ...about("101 Kitchen"),
          id: id(1),
          kind: "changed",
          fields: [
            { field: "CFMSupplyCooling", recorded: cfm(120), current: cfm(135) },
            { field: "CFMSupplyActual", recorded: cfm(120), current: cfm(135) },
            { field: "System", recorded: { value: "1 AHU-1" }, current: { value: "2 AHU-2" } },
          ],
        },
        { ...about("103 Attic"), id: id(3), kind: "removed" },
        { ...about("104 Loft"), id: id(4), kind: "added" },
      ],
    };
    const compared = await changes();
    expect(compared).toEqual({
      fileName: "made-up.r10",
      sha256: second,
      earlier: [{ ...revision, acceptedFor: expect.any(Array) }],
    });
    expect(compared.earlier[0].acceptedFor.toSorted()).toEqual(
      [kitchen.subject, hall.subject].toSorted(),
    );

    expect(await accept("Kitchen")).toMatchObject({ state: "succeeded" });
    expect((await changes()).earlier).toEqual([{ ...revision, acceptedFor: [hall.subject] }]);
    expect(await accept("Hall")).toMatchObject({ state: "succeeded" });
    expect((await changes()).earlier).toEqual([]);
  } finally {
    await host.close();
  }
});

test("An earlier report that cannot be read is said to be unknown, never unchanged", async () => {
  let refusal: string | null = null;
  const host = await bootRooms({
    refusal: () => refusal,
    plans: [{ view: "plan-1", level: "Level 1", name: "Level 1", rooms: ["Kitchen"] }],
  });
  const path = join(host.isolatedRoot, "made-up.r10");
  try {
    writeFileSync(path, reportBytes([reportRow(1, "Kitchen", 120, 150)]));
    const first = await host.chooseReport(path);
    const { subject } = (await host.house()).rooms[0]!;
    writeFileSync(path, reportBytes([reportRow(1, "Kitchen", 135, 150)]));
    refusal = "The made-up reader stopped";
    await host.chooseReport(path);
    await host.act("decisions.record", {
      decision: {
        kind: "value",
        key: { product: "rooms", cell: "supply-cfm", subject },
        label: "Supply airflow for Kitchen",
        value: 120,
        unit: "cfm",
        why: "",
        basis: {
          inputs: [{ reading: "loads.report", subject: id(1), values: {} }],
          covers: [subject],
          calc: "rooms.supply-kept@1",
        },
        citations: [{ sha256: first, label: "made-up.r10" }],
      },
      saw: [],
    });
    const { sha256, earlier } = await host.value("rooms.report-changes");
    expect(sha256).toBeNull();
    expect(earlier).toEqual([
      expect.objectContaining({ sha256: first, error: refusal, changes: [] }),
    ]);
  } finally {
    await host.close();
  }
});

test("Calculated loads stand beside the imported ones under their own mark, and say plainly when the firm has no tables", async () => {
  const prevManualJ = process.env[MANUAL_J_OPT_IN_ENV];
  process.env[MANUAL_J_OPT_IN_ENV] = "1";
  const host = await boot();
  const file = (name: string, content: string) => {
    const path = join(host.isolatedRoot, name);
    writeFileSync(path, content);
    return path;
  };
  try {
    expect(await host.value("rooms.loads")).toEqual({ imported: null, calculated: null });
    await host.chooseReport(
      file("made-up.r10", reportBytes([reportRow(1, "Kitchen", 120, 100)], [reportSystem(31, 1)])),
    );
    expect(await host.value("rooms.loads")).toMatchObject({
      imported: { mark: IMPORTED_MARK, systems: [{ label: "1 AHU-1" }] },
      calculated: null,
    });
    const path = file("made-up-house.json", JSON.stringify({ ...madeUpHouse, ventilation: [] }));
    const source = { fileName: "made-up-house.json", sha256: sha256Hex(readFileSync(path)) };
    await host.act("decisions.record", { decision: houseChoice(source, path), saw: [] });
    expect((await host.value("rooms.loads")).calculated).toEqual({
      mark: CALCULATED_MARK,
      fileName: "made-up-house.json",
      error: NO_TABLES,
      systems: [],
      building: {},
    });
    const settings = join(host.isolatedRoot, "shared-drive", "Software", "Pe.Tools", "Settings");
    mkdirSync(settings, { recursive: true });
    writeFileSync(
      join(settings, "loads.json"),
      JSON.stringify({ manualJTables: file("made-up-tables.json", JSON.stringify(tables)) }),
    );
    expect(await host.value("rooms.loads")).toMatchObject({
      imported: {
        mark: IMPORTED_MARK,
        systems: [{ values: { CalculatedHeatingLoad: { value: 24_000 } } }],
      },
      calculated: { mark: CALCULATED_MARK, error: null, systems: [{ label: "System" }] },
    });
  } finally {
    if (prevManualJ === undefined) delete process.env[MANUAL_J_OPT_IN_ENV];
    else process.env[MANUAL_J_OPT_IN_ENV] = prevManualJ;
    await host.close();
  }
});
