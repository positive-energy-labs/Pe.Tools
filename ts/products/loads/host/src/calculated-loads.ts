import { readFile } from "node:fs/promises";
import { decisionSubject } from "@pe/host-contracts/agent";
import {
  CALCULATED_MARK,
  LOADS_CALCULATED,
  NO_TABLES,
  NOT_APPROVED,
  type CalculatedLoads,
} from "@pe/loads-contract/calculated-loads";
import { houseSchema, type House } from "@pe/loads-contract/house";
import { buildingFields, loadsSystemsReading } from "@pe/loads-contract/imported-report";
import { Refused, sha256Hex } from "@pe/host-core";
import type { PublishedReading } from "@pe/host-core/readings";
import { assemble } from "@pe/loads-domain/assemble";
import { checkHouse } from "@pe/loads-domain/check-house";
import { rateHouse } from "@pe/loads-domain/rate-house";
import { tablesSchema } from "@pe/loads-domain/tables";
import { Effect, Schema, SchemaIssue } from "effect";
import { stated } from "./imported-report.ts";

const refusal = (problem: string, message: string) =>
  new Refused({ problem: `loads.${problem}`, status: 422, message });
const placeOf = SchemaIssue.makeFormatterStandardSchemaV1();

const readJson = Effect.fn("Loads.readJson")(function* <S extends Schema.Top>(
  what: "tables" | "house",
  schema: S,
  path: string,
  said = path,
) {
  const about = what === "tables" ? `The Manual J tables file ${said}` : `The house file ${said}`;
  const bytes = yield* Effect.tryPromise({
    try: () => readFile(path),
    catch: (error) =>
      refusal(what, `${about} cannot be read: ${(error as NodeJS.ErrnoException).code}`),
  });
  const json = yield* Effect.try({
    try: (): unknown => JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")),
    catch: () => refusal(what, `${about} is not JSON`),
  });
  const value = yield* Schema.decodeUnknownEffect(schema)(json).pipe(
    Effect.mapError(({ issue }) =>
      refusal(
        what,
        `${about} is not in the expected form at ${placeOf(issue).issues[0]?.path?.map(String).join(".") || "the top level"}`,
      ),
    ),
  );
  return { value, sha256: sha256Hex(bytes) };
});

export const manualJTables = Effect.fn("Loads.manualJTables")(function* (firm: {
  readonly value?: unknown;
  readonly problem?: string | null;
}) {
  if (firm.problem)
    return yield* refusal("settings", `The firm's loads settings cannot be read: ${firm.problem}`);
  const path = (firm.value as { manualJTables?: unknown } | null | undefined)?.manualJTables;
  if (typeof path !== "string" || !path) return yield* refusal("no-tables", NO_TABLES);
  return yield* readJson("tables", tablesSchema, path);
});
type ReadTables = Effect.Success<ReturnType<typeof manualJTables>>;

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

function systemRows(house: House, tables: ReadTables["value"]) {
  const { heating, cooling } = house.conditions;
  const loads = assemble(house, rateHouse(house, tables)).systems;
  return house.systems.map(({ id, name, coolingControl }, index) => {
    const { total, glass } = loads[index]!;
    const method = glass.procedure === "peak" ? "Peak" : "Average";
    return {
      id,
      name,
      total,
      row: {
        CalculatedHeatingLoad: total.heatingBtuh,
        [`CalculatedCoolingSensibleLoad${method}`]: total.sensibleBtuh,
        [`CalculatedCoolingLatentLoad${method}`]: total.latentBtuh,
        CalculatedPeakMethodForSystem: method === "Peak",
        CalculatedPeakMethodForRooms: coolingControl !== "single-zone",
        SummerIndoorDryBulb: cooling.indoorF,
        SummerOutdoorDryBulb: cooling.outdoorF,
        WinterIndoorDryBulb: heating.indoorF,
        WinterOutdoorDryBulb: heating.outdoorF,
      },
    };
  });
}

export const calculatedLoads = Effect.fn("Loads.calculatedLoads")(function* (
  tables: ReadTables,
  path: string,
  fileName: string,
): Effect.fn.Return<CalculatedLoads, Refused> {
  const { value: house, sha256 } = yield* readJson("house", houseSchema, path, fileName);
  const problems = checkHouse(house).map(({ code, id, reference }) =>
    [code, id, reference].filter(Boolean).join(" "),
  );
  if (problems.length)
    return yield* refusal(
      "house",
      `${fileName} is not a complete house, so no load was calculated: ${problems.join("; ")}`,
    );
  const systems = yield* Effect.try({
    try: () => systemRows(house, tables.value),
    catch: (error) =>
      refusal("house", `${fileName} cannot be calculated: ${(error as Error).message}`),
  });
  return {
    origin: "calculated",
    mark: CALCULATED_MARK,
    notice: NOT_APPROVED,
    reading: LOADS_CALCULATED,
    source: { fileName, sha256 },
    tablesSha256: tables.sha256,
    systems: systems.map(({ id, name, row }) => ({
      id,
      name,
      ...stated(row, loadsSystemsReading.fields),
    })),
    building: stated(
      {
        BuildingHeatingLoad: sum(systems.map(({ total }) => total.heatingBtuh)),
        BuildingCoolingLoadNet: sum(
          systems.map(({ total }) => total.sensibleBtuh + total.latentBtuh),
        ),
        BuildingArea: sum(house.rooms.map((room) => room.floorAreaSquareFeet)),
        PeopleInBuilding: sum(house.rooms.map((room) => room.occupants)),
      },
      buildingFields,
    ),
  };
});

export const publishedCalculation = ({
  reading: _reading,
  systems,
  ...facts
}: CalculatedLoads): PublishedReading => ({
  sha256: facts.source.sha256,
  facts,
  rows: new Map(
    systems.map(({ id, name, values, missing }) => [
      decisionSubject({ keyKind: "name", key: [id] }),
      {
        label: `${name || `System ${id}`} · ${CALCULATED_MARK}`,
        values,
        facts: { origin: facts.origin, missing: [...missing] },
      },
    ]),
  ),
});
