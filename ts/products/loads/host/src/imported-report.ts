import {
  LOADS_REPORT,
  loadsReportReading,
  type ImportedLoadReport,
  type ImportedRoomValues,
} from "@pe/loads-contract/imported-report";
import { decisionSubject, type ReadingDeclaration } from "@pe/host-contracts/agent";
import type { PublishedReading } from "@pe/host-core/readings";
import { Refused } from "@pe/host-core";
import { Effect } from "effect";
import type { RhvacFile, RhvacRow } from "@pe/host-internal/rhvac-file";

const fields: ReadingDeclaration["fields"] = loadsReportReading.fields;
const finite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function readRoom(row: RhvacRow) {
  const values: Record<string, ImportedRoomValues[string]> = {};
  const missing: string[] = [];
  for (const [field, { unit }] of Object.entries(fields)) {
    const value = finite(row[field]);
    if (value === null) missing.push(field);
    else values[field] = unit === undefined ? { value } : { value, unit };
  }
  return {
    number: finite(row.Number),
    name: typeof row.Description === "string" ? row.Description : null,
    values,
    missing,
  };
}

export const importedLoadReport = Effect.fn("Loads.importedLoadReport")(function* (
  file: RhvacFile,
  fileName: string,
): Effect.fn.Return<ImportedLoadReport, Refused> {
  const rooms = new Map<number, ImportedLoadReport["rooms"][number]>();
  for (const row of file.tables.Room.rows) {
    const identifier = row.Identifier;
    if (typeof identifier !== "number" || !Number.isInteger(identifier) || rooms.has(identifier))
      return yield* new Refused({
        problem: "loads.report-rooms",
        status: 422,
        message: `${fileName} does not give every room its own Identifier, so its rooms cannot be told apart.`,
      });
    rooms.set(identifier, { identifier, ...readRoom(row) });
  }
  return {
    origin: "imported",
    reading: LOADS_REPORT,
    source: { fileName, sha256: file.sha256 },
    rooms: [...rooms.values()],
  };
});

export const publishedReport = ({ source, rooms }: ImportedLoadReport): PublishedReading => ({
  sha256: source.sha256,
  rows: new Map(
    rooms.map(({ identifier, number, name, values }) => [
      decisionSubject({ keyKind: "name", key: [String(identifier)] }),
      {
        label: [number, name].filter((part) => part !== null).join(" ") || `Room ${identifier}`,
        values,
      },
    ]),
  ),
});
