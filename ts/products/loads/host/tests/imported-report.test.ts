import { createHash } from "node:crypto";
import { checkReading } from "@pe/host-contracts/agent";
import { loadReportSchema } from "@pe/loads-contract/report";
import { loadsReportReading } from "@pe/loads-contract/imported-report";
import { Effect, Schema } from "effect";
import { expect, it } from "vite-plus/test";
import { sealRhvacFile } from "@pe/host-internal/rhvac-file";
import { importedLoadReport } from "../src/imported-report.ts";
import { inspectedReport, itWithReports } from "./private-reports.fixture.ts";

const read = (raw: unknown) => Effect.runSync(importedLoadReport(sealRhvacFile(raw), "report.r10"));
const inspected = (rows: readonly Record<string, unknown>[], hash = "a") => ({
  schemaVersion: 1,
  source: { sha256: hash.repeat(64) },
  tables: { Room: { rows } },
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
      Object.keys(loadsReportReading.fields).some(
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
