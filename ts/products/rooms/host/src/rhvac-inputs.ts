import type { RhvacFile, RhvacRow } from "@pe/host-internal/rhvac-file";
import type {
  RhvacAssemblyCatalogData,
  RhvacExtractData,
} from "@pe/rooms-contract/local-operations";
import { sha256Hex } from "@pe/host-core";

function finite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw Error(`${field} has no readable number`);
  return value;
}
const text = (value: unknown) => (typeof value === "string" ? value : "");
const by = (field: string) => (a: RhvacRow, b: RhvacRow) =>
  finite(a[field], field) - finite(b[field], field);

function list(row: RhvacRow, field: string): readonly unknown[] {
  const value = row[field];
  if (value === null) return [];
  if (!Array.isArray(value)) throw Error(`Room ${row.Number}: ${field} cannot be read`);
  return value;
}

function surfaces<T>(
  row: RhvacRow,
  kind: string,
  counted: string,
  read: (number: (field: string, fallback?: number) => number, index: number) => T | null,
) {
  return list(row, `${kind}${counted}`).flatMap((_, index) => {
    const number = (field: string, fallback = 0) =>
      finite(list(row, `${kind}${field}`)[index] ?? fallback, `${kind}${field}`);
    const values = read(number, index);
    return values === null
      ? []
      : [
          {
            assembly: text(list(row, `${kind}Description`)[index]),
            uValue: number("UValue"),
            ...values,
          },
        ];
  });
}

const AIR = {
  cfmSupplyCooling: "CFMSupplyCooling",
  cfmSupplyHeating: "CFMSupplyHeating",
  cfmSupplyActual: "CFMSupplyActual",
  temperatureInDuct: "TemperatureInDuct",
  registersCalculated: "RegistersCalculated",
};
const BUILDING = {
  areaSquareFeet: "BuildingArea",
  people: "PeopleInBuilding",
  coolingLoadNetBtuh: "BuildingCoolingLoadNet",
  coolingLoadRecommendedBtuh: "BuildingCoolingLoadRecommended",
  heatingLoadBtuh: "BuildingHeatingLoad",
  heatingLoadRecommendedBtuh: "BuildingHeatingLoadRecommended",
};
const present = (row: RhvacRow | undefined, names: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(names).flatMap(([name, field]) => {
      const value = row?.[field];
      return typeof value === "number" ? [[name, value]] : [];
    }),
  );

function room(row: RhvacRow): RhvacExtractData["rooms"][number] {
  const cell = (field: string) => finite(row[field], `Room ${row.Number}: ${field}`);
  return {
    identifier: cell("Identifier"),
    number: cell("Number"),
    name: text(row.Description),
    systemNumber: cell("SystemNumber"),
    zoneNumber: cell("ZoneNumber"),
    areaSquareFeet: cell("Length") * cell("Width"),
    ceilingHeightFeet: cell("Height"),
    people: cell("PeopleNumber"),
    lightingWatts: cell("LightingWatts"),
    equipmentSensibleBtuh: cell("EquipmentSensible"),
    equipmentLatentBtuh: cell("EquipmentLatent"),
    ventilationCfm: cell("VentilationCFM"),
    loads: present(row, AIR),
    floors: surfaces(row, "Floor", "Length", (number) => {
      const areaSquareFeet = number("Length") * number("Width", 1);
      const exposedPerimeterFeet = number("Perimeter");
      return areaSquareFeet || exposedPerimeterFeet
        ? { areaSquareFeet, exposedPerimeterFeet }
        : null;
    }),
    roofs: surfaces(row, "Roof", "Length", (number) =>
      number("Length")
        ? { areaSquareFeet: number("Length"), areaMultiplier: number("Width", 1) }
        : null,
    ),
    walls: surfaces(row, "Wall", "Length", (number, index) =>
      number("Length")
        ? {
            index1: index + 1,
            lengthFeet: number("Length"),
            heightFeet: number("Height"),
            direction: number("Direction"),
          }
        : null,
    ),
    glass: surfaces(row, "Glass", "Width", (number) =>
      number("Width")
        ? {
            widthFeet: number("Width"),
            heightFeet: number("Height"),
            wallReference: number("Reference"),
            shgc: number("SHGC"),
            occurrences: number("Occurrences", 1),
          }
        : null,
    ),
    doors: surfaces(row, "Door", "Width", (number) =>
      number("Width")
        ? {
            widthFeet: number("Width"),
            heightFeet: number("Height"),
            wallReference: number("Reference"),
          }
        : null,
    ),
  };
}

function system(row: RhvacRow) {
  const calculated = Object.entries(row).flatMap(([field, value]) =>
    field.startsWith("Calculated") && (typeof value === "number" || typeof value === "boolean")
      ? [[`c${field.slice(1)}`, Number(value)]]
      : [],
  );
  return {
    number: finite(row.Number, "System Number"),
    name: text(row.Description),
    ...Object.fromEntries(calculated),
  };
}

export function rhvacInputs({ tables }: RhvacFile, fileName: string): RhvacExtractData {
  const projectTitle = text(tables.Project.rows[0]?.ProjectTitle);
  const clientName = text(tables.Client.rows[0]?.ClientName);
  return {
    sourceFile: fileName,
    fileIdentity: {
      fileName,
      projectTitle,
      clientName,
      stamp: sha256Hex(`${projectTitle}\0${clientName}`).slice(0, 16),
    },
    building: present(tables.Results.rows[0], BUILDING),
    systems: tables.System.rows.toSorted(by("Number")).map(system),
    rooms: tables.Room.rows.toSorted(by("Number")).map(room),
  };
}

export function rhvacAssemblies({ tables }: RhvacFile, fileName: string): RhvacAssemblyCatalogData {
  const rooms = tables.Room.rows.toSorted(by("Identifier"));
  const used = (kind: string) => {
    const seen = new Map<string, { name: string; uValue: number; shgc?: number }>();
    for (const row of rooms)
      for (const { assembly: name, ...values } of surfaces(row, kind, "Description", (number) =>
        kind === "Glass" ? { shgc: number("SHGC") } : {},
      ))
        if (name.trim() && !seen.has(name)) seen.set(name, { name, ...values });
    return [...seen.values()];
  };
  return {
    sourceFile: fileName,
    floors: used("Floor"),
    roofs: used("Roof"),
    walls: used("Wall"),
    glass: used("Glass"),
    doors: used("Door"),
  };
}
