import { createHash } from "node:crypto";
import { checkReading } from "@pe/host-contracts/agent";
import { loadReportSchema } from "@pe/loads-contract/report";
import {
  capacityFields,
  loadsReportReading,
  loadsSystemsReading,
  outdoorFields,
  reportRoomFields,
} from "@pe/loads-contract/imported-report";
import {
  importedLoadReport,
  publishedReport,
  publishedSystems,
} from "@pe/loads-contract/read-report";
import { Effect, Schema } from "effect";
import { expect, it } from "vite-plus/test";
import { sealRhvacFile, type RhvacRow } from "@pe/host-internal/rhvac-file";
import { inspectedReport, itWithReports } from "./private-reports.fixture.ts";

const read = (raw: unknown) => Effect.runSync(importedLoadReport(sealRhvacFile(raw), "report.r10"));
const inspected = (rows: readonly RhvacRow[], tables: Record<string, RhvacRow[]> = {}) => ({
  schemaVersion: 1,
  source: { sha256: "a".repeat(64) },
  tables: {
    Room: { rows },
    ...Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, { rows }])),
  },
});
const airflow = ["CFMSupplyCooling", "CFMSupplyHeating", "CFMSupplyActual"];

itWithReports.each([
  ["project-a.r10", "project-a-party.r10", 151, 53],
  ["project-f-dd.rh9", "project-f.rh9", 27, 26],
])("%s against %s: every room as the file states it", (before, after, count, changed) => {
  const reports = [before, after].map((name) => {
    const raw = inspectedReport(name) as {
      source: { bytesBase64: string };
      tables: { Room: { rows: Record<string, unknown>[] } };
    };
    const report = read(raw);
    expect(report.source.sha256).toBe(
      createHash("sha256").update(Buffer.from(raw.source.bytesBase64, "base64")).digest("hex"),
    );
    expect(report.rooms).toHaveLength(count);
    const wrong = report.rooms.filter((room, index) =>
      Object.keys(reportRoomFields).some(
        (field) => room.values[field]?.value !== raw.tables.Room.rows[index]![field],
      ),
    );
    expect(wrong.length).toBe(0);
    return report;
  });
  const later = new Map(reports[1]!.rooms.map((room) => [room.identifier, room.values]));
  const checks = reports[0]!.rooms.map((room) =>
    checkReading(loadsReportReading, room.values, later.get(room.identifier) ?? null),
  );
  const moved = checks.filter(
    (check) =>
      check.state === "changed" && check.changes.some(({ field }) => airflow.includes(field)),
  );
  expect(checks.filter(({ state }) => state === "cant-check").length).toBe(0);
  expect(moved.length).toBe(changed);
});

it("reports an absent, empty or non-finite field as missing and keeps a stated zero", () => {
  const recorded = read(
    inspected([{ Identifier: 7, Number: 1, Description: "A", CFMSupplyActual: 120 }]),
  ).rooms[0]!;
  const room = read(
    inspected([
      {
        Identifier: 7,
        Number: 1,
        Description: "A",
        CFMSupplyCooling: null,
        CFMSupplyHeating: 0,
        RegistersCalculated: { $number: "NaN" },
      },
    ]),
  ).rooms[0]!;
  expect(room.values).toEqual({ CFMSupplyHeating: { value: 0, unit: "cfm" } });
  expect(room.missing).toEqual(
    expect.arrayContaining(["CFMSupplyCooling", "CFMSupplyActual", "RegistersCalculated"]),
  );
  expect(checkReading(loadsReportReading, recorded.values, room.values)).toMatchObject({
    state: "cant-check",
  });
});

it("tells rooms with one number apart by Identifier, and refuses a file that cannot", () => {
  const twins = read(
    inspected([
      { Identifier: 7, Number: 1, CFMSupplyActual: 10 },
      { Identifier: 8, Number: 1, CFMSupplyActual: 20 },
    ]),
  );
  expect(twins.rooms.map((room) => [room.identifier, room.values.CFMSupplyActual?.value])).toEqual([
    [7, 10],
    [8, 20],
  ]);
  expect(() => read(inspected([{ Identifier: 7 }, { Identifier: 7 }]))).toThrow("told apart");
  expect(() => read(inspected([{ Number: 1 }]))).toThrow("told apart");
  expect(() => sealRhvacFile({ ...inspected([]), tables: {} })).toThrow();
});

it("cannot be decoded as a calculated load report", () => {
  const report = read(inspected([{ Identifier: 7 }]));
  expect(() => Schema.decodeUnknownSync(loadReportSchema)(report)).toThrow();
});

itWithReports.each(["project-a.r10", "project-a-party.r10", "project-f-dd.rh9", "project-f.rh9"])(
  "%s: every room is on the system whose Number it states, and every system value is the file's",
  (name) => {
    const raw = inspectedReport(name) as { tables: Record<string, { rows: RhvacRow[] }> };
    const [rooms, systems, [outdoor]] = ["Room", "System", "OutdoorDesign"].map(
      (table) => raw.tables[table]!.rows,
    ) as [RhvacRow[], RhvacRow[], RhvacRow[]];
    const report = read(raw);
    const published = publishedSystems(report);
    const rows = [...published.rows.values()];
    expect(rows).toHaveLength(systems.length);
    const systemNumbers = new Map(systems.map((row) => [`name:["${row.Identifier}"]`, row.Number]));
    expect([...published.rows.keys()]).toEqual([...systemNumbers.keys()]);
    const astray = [...publishedReport(report).rows.values()].filter(
      ({ values }, index) =>
        systemNumbers.get(String(values.System!.value)) !== rooms[index]!.SystemNumber,
    );
    expect(astray.length).toBe(0);
    const wrong = rows.flatMap(({ values }, index) =>
      Object.keys(loadsSystemsReading.fields).filter((field) => {
        const stated = { ...outdoor, ...systems[index] }[field];
        return (
          values[field]?.value !== (field in capacityFields && stated === 0 ? undefined : stated)
        );
      }),
    );
    expect(wrong).toEqual([]);
  },
);

it("publishes each system by Identifier with the design conditions, an unentered capacity as missing, and a typed credit as printed", () => {
  const report = read(
    inspected(
      [
        { Identifier: 7, Number: 1, SystemNumber: 2 },
        { Identifier: 8, Number: 2, SystemNumber: 9 },
      ],
      {
        System: [
          { Identifier: 2, Number: 1, CapacityCooling: 24_000 },
          {
            Identifier: 5,
            Number: 2,
            Description: "Upstairs",
            CalculatedCoolingSensibleLoadAverage: 18_000,
            CalculatedPeakMethodForSystem: false,
            MiscellaneousReturnLatentGain: -1279,
            MiscellaneousSupplyLatentGain: 0,
            CapacityCooling: 0,
          },
        ],
        OutdoorDesign: [
          { SummerOutdoorDryBulb: 100, SummerOutdoorWetBulb: 74, WinterOutdoorDryBulb: 30 },
        ],
        Results: [{ BuildingHeatingLoad: 40_000 }],
      },
    ),
  );
  expect([...publishedReport(report).rows.values()].map(({ values }) => values.System)).toEqual([
    { value: 'name:["5"]' },
    { value: null },
  ]);
  const systems = publishedSystems(report);
  expect(systems.facts).toMatchObject({
    origin: "imported",
    building: { values: { BuildingHeatingLoad: { value: 40_000, unit: "Btu/h" } } },
  });
  const [first, upstairs] = [...systems.rows.values()];
  expect(first!.values.CapacityCooling).toEqual({ value: 24_000, unit: "Btu/h" });
  expect(upstairs).toEqual({
    label: "2 Upstairs",
    values: {
      CalculatedCoolingSensibleLoadAverage: { value: 18_000, unit: "Btu/h" },
      CalculatedPeakMethodForSystem: { value: false },
      MiscellaneousReturnLatentGain: { value: -1279, unit: "Btu/h" },
      MiscellaneousSupplyLatentGain: { value: 0, unit: "Btu/h" },
      ...Object.fromEntries(
        Object.keys(outdoorFields).map((field, i) => [
          field,
          { value: [100, 74, 30][i], unit: "°F" },
        ]),
      ),
    },
    facts: { origin: "imported", missing: expect.arrayContaining(Object.keys(capacityFields)) },
  });
  const later = (by: number) =>
    checkReading(loadsSystemsReading, upstairs!.values, {
      ...upstairs!.values,
      CalculatedCoolingSensibleLoadAverage: { value: 18_000 + by, unit: "Btu/h" },
    }).state;
  expect([later(0.9), later(2)]).toEqual(["unchanged", "changed"]);
});
