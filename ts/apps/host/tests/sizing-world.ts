import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Sizing, SizingUnit } from "@pe/sizing-contract/product";
import { bootRooms, reportBytes, reportRow, reportSystem } from "./rooms-house-world.ts";

export type Placed = {
  readonly id: string;
  readonly mark: string;
  readonly family: string;
  readonly connectors?: boolean;
};
export const id = (n: number) => `name:["${n}"]`;
export const LOADS = {
  CalculatedCoolingLatentLoadAverage: 2_000,
  CalculatedCoolingSensibleLoadPeak: 21_000,
  CalculatedCoolingLatentLoadPeak: 2_400,
  CalculatedRoomsOnlyLatentGainAverage: 1_400,
  CalculatedRoomsOnlyLatentGainPeak: 1_400,
  MiscellaneousReturnLatentGain: 0,
  MiscellaneousSupplyLatentGain: 0,
};

export async function bootSizing({
  placed,
  systems = [reportSystem(31, 1, LOADS), reportSystem(32, 2, LOADS)],
  ...options
}: {
  readonly placed: Placed[];
  readonly systems?: object[];
} & Partial<Parameters<typeof bootRooms>[0]>) {
  const families = () => [...new Set(placed.map(({ family }) => family))];
  const element = ({ id, mark, family }: Placed, index: number) => ({
    elementId: 900 + index,
    elementUniqueId: id,
    className: "FamilyInstance",
    categoryName: "Mechanical Equipment",
    name: "Standard",
    familyName: family,
    typeName: "Standard",
    mark,
  });
  const world = await bootRooms({
    plans: [{ view: "view-1", level: "Level 1", name: "Level 1", rooms: ["Kitchen", "Hall"] }],
    ...options,
    native: {
      "revit.catalog.loaded-families": () => ({
        summary: {
          totalFamilies: families().length,
          placedFamilies: families().length,
          unplacedFamilies: 0,
          totalTypes: families().length,
          totalPlacedInstances: placed.length,
          truncated: false,
        },
        families: families().map((familyName, index) => ({
          familyId: 500 + index,
          familyUniqueId: `family-${familyName}`,
          familyName,
          categoryName: "Mechanical Equipment",
          typeCount: 1,
          placedInstanceCount: 1,
          types: [{ typeName: "Standard", typeId: 700 + index }],
        })),
        issues: [],
      }),
      "revit.resolve.family-instances": ({ familyId, familyUniqueId }) => {
        const found = placed.filter(({ family }) => `family-${family}` === familyUniqueId);
        return {
          familyId,
          familyUniqueId,
          instances: found.map((unit, index) => ({ ...element(unit, index), mark: null })),
          page: { totalCount: found.length, returnedCount: found.length, isTruncated: false },
          issues: [],
        };
      },
      "revit.detail.elements": ({ query }) => {
        const asked: string[] = query.elementUniqueIds;
        const found = placed.filter(({ id }) => asked.includes(id));
        return {
          documentTitle: "Made up",
          isFamilyDocument: false,
          queryKind: "ElementReferences",
          requestedElementCount: asked.length,
          resolvedElementCount: found.length,
          entries: found.map((unit, index) => ({
            ...element(unit, index),
            effectiveIdentitySource: "Mark",
            levelName: "Level 1",
          })),
          issues: [],
        };
      },
    },
  });
  const file = (name: string, content: string) => {
    const path = join(world.isolatedRoot, name);
    writeFileSync(path, content);
    return path;
  };
  const report = (name: string, rows: readonly object[], of = systems) =>
    world.chooseReport(file(name, reportBytes(rows, of)));
  const ROOMS = [reportRow(1, "Kitchen", 120, 100), reportRow(2, "Hall", 60, 50)];
  await report("made-up.r10", ROOMS);
  const read = (): Promise<Sizing> => world.value("sizing.units");
  const unit = async (mark: string): Promise<SizingUnit> => {
    const found = (await read()).units.find(({ name }) => name === mark);
    if (!found) throw Error(`no unit ${mark}`);
    return found;
  };
  const matchRoom = async (name: string, row: number | null) => {
    const room = (await world.house()).rooms.find((each) => each.name === name)!;
    const said = await world.act("rooms.match", {
      room: room.subject,
      parts: row === null ? [] : [{ id: id(row) }],
      saw: room.matchSaw,
      work: await world.work("rooms"),
    });
    if (said.state !== "succeeded") throw Error(said.error);
  };
  const act = async (key: string, input: object) =>
    world.act(key, {
      ...input,
      ...(key.startsWith("sizing.") && { work: await world.work("sizing") }),
    });
  const stage = (mark: string, cells: Readonly<Record<string, unknown>>) =>
    unit(mark).then(({ subject }) =>
      world.stage(
        "sizing",
        Object.entries(cells).map(([cell, value]) => ({
          path: [cell, subject, "edit"],
          value: value === null ? null : { value },
        })),
      ),
    );
  const select = async (mark: string, why = "") => {
    const { subject, against, selectionSaw } = await unit(mark);
    return act("sizing.select", { unit: subject, against, why, saw: selectionSaw });
  };
  const match = async (mark: string, systems: string[], role = "indoor") => {
    const { subject, matchSaw } = await unit(mark);
    return act("sizing.match", { unit: subject, role, systems, saw: matchSaw });
  };
  return { ...world, file, report, ROOMS, read, unit, matchRoom, act, stage, select, match };
}
