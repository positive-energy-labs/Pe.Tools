import {
  decisionSubject,
  everyRefusalCode,
  type ReadingDeclaration,
} from "@pe/host-contracts/agent";
import { Effect, Schema } from "effect";
import {
  buildingFields,
  capacityFields,
  IMPORTED_MARK,
  LOADS_REPORT,
  loadsSystemsReading,
  reportRoomFields,
  type ImportedLoadReport,
  type ImportedValues,
} from "./imported-report.ts";

type RhvacRow = Readonly<Record<string, unknown>>;
type Table = { readonly rows: readonly RhvacRow[] };
interface RhvacFile {
  readonly sha256: string;
  readonly tables: Readonly<Record<"Room" | "System" | "OutdoorDesign" | "Results", Table>>;
}
export class UnreadableReport extends Schema.TaggedError<UnreadableReport>()("UnreadableReport", {
  problem: Schema.Literals(everyRefusalCode),
  message: Schema.String,
}) {}

const finite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

export function stated(row: RhvacRow, fields: ReadingDeclaration["fields"]) {
  const values: Record<string, ImportedValues[string]> = {};
  const missing: string[] = [];
  for (const [field, { unit }] of Object.entries(fields)) {
    const held = row[field];
    const value =
      typeof held === "boolean"
        ? held
        : field in capacityFields && held === 0
          ? null
          : finite(held);
    if (value === null) missing.push(field);
    else values[field] = unit === undefined ? { value } : { value, unit };
  }
  return { values, missing };
}

const numbered = Effect.fn("Loads.numbered")(function* (
  kind: "room" | "system",
  rows: readonly RhvacRow[],
  fields: ReadingDeclaration["fields"],
  fileName: string,
) {
  const seen = new Map<number, RhvacRow>();
  for (const row of rows) {
    const identifier = row.Identifier;
    if (typeof identifier !== "number" || !Number.isInteger(identifier) || seen.has(identifier))
      return yield* new UnreadableReport({
        problem: `loads.report-${kind}s`,
        message: `${fileName} does not give every ${kind} its own Identifier, so its ${kind}s cannot be told apart.`,
      });
    seen.set(identifier, row);
  }
  return Array.from(seen, ([identifier, row]) => ({
    identifier,
    number: finite(row.Number),
    name: typeof row.Description === "string" ? row.Description : null,
    ...stated(row, fields),
    row,
  }));
});

export const importedLoadReport = Effect.fn("Loads.importedLoadReport")(function* (
  { sha256, tables }: RhvacFile,
  fileName: string,
): Effect.fn.Return<ImportedLoadReport, UnreadableReport> {
  const rooms = yield* numbered("room", tables.Room.rows, reportRoomFields, fileName);
  const systems = yield* numbered(
    "system",
    tables.System.rows.map((row) => ({ ...tables.OutdoorDesign.rows[0], ...row })),
    loadsSystemsReading.fields,
    fileName,
  );
  const systemOf = (number: unknown) => {
    const found = systems.filter((system) => system.number !== null && system.number === number);
    return found.length === 1 ? found[0]!.identifier : null;
  };
  return {
    origin: "imported",
    reading: LOADS_REPORT,
    source: { fileName, sha256 },
    rooms: rooms.map(({ row, ...room }) => ({ ...room, system: systemOf(row.SystemNumber) })),
    systems: systems.map(({ row: _row, ...system }) => system),
    building: stated(tables.Results.rows[0] ?? {}, buildingFields),
  };
});

const named = (identifier: number) =>
  decisionSubject({ keyKind: "name", key: [String(identifier)] });
const labelled = (kind: string, row: ImportedLoadReport["systems"][number]) =>
  [row.number, row.name].filter((part) => part !== null).join(" ") || `${kind} ${row.identifier}`;

export const publishedReport = ({ source, rooms }: ImportedLoadReport) => ({
  sha256: source.sha256,
  rows: new Map(
    rooms.map((room) => [
      named(room.identifier),
      {
        label: labelled("Room", room),
        values: {
          ...room.values,
          System: { value: room.system === null ? null : named(room.system) },
        },
      },
    ]),
  ),
});

export const publishedSystems = ({ origin, source, systems, building }: ImportedLoadReport) => ({
  sha256: source.sha256,
  facts: { origin, mark: IMPORTED_MARK, source, building },
  rows: new Map(
    systems.map((system) => [
      named(system.identifier),
      {
        label: labelled("System", system),
        values: system.values,
        facts: { origin, missing: [...system.missing] },
      },
    ]),
  ),
});
