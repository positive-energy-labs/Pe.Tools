import { RhvacError, RhvacRunner } from "@pe/host-core";
import type { RhvacFile } from "@pe/host-internal/rhvac-file";
import type {
  RhvacExtractData,
  RhvacSyncRequest,
  RhvacSyncResult,
} from "@pe/rooms-contract/local-operations";
import { Cause, Effect, Exit } from "effect";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { rhvacInputs } from "../../../products/rooms/host/src/rhvac-inputs.ts";
import { desktopRhvacRunnerLayer } from "../src/local/contributions.ts";
import { settleExit } from "./effect-test.ts";

type Room = RhvacExtractData["rooms"][number];
type Cell = string | number | null | { readonly base64: string };
type Row = Record<string, Cell>;
type Values = readonly (string | number)[];

const REPO = resolve(import.meta.dirname, "../../../..");
const FIXTURE = join(import.meta.dirname, "rhvac-sync-fixture.ps1");
const PS32 = "C:\\Windows\\SysWOW64\\WindowsPowerShell\\v1.0\\powershell.exe";
const [INT, SINGLE, TEXT, BOOL] = [0x2003, 0x2004, 0x2008, 0x200b];
const fixture = (...args: string[]) =>
  execFileSync(
    PS32,
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", FIXTURE, ...args],
    { encoding: "utf8", windowsHide: true },
  );

const TYPES: Record<string, number> = {
  FloorDescription: TEXT,
  FloorConstructionMaterial: TEXT,
  FloorCategory: INT,
  FloorSealedCrawlSpace: BOOL,
  FloorCrawlSpaceWallUValue: SINGLE,
  FloorRadiant: BOOL,
  FloorOptions: TEXT,
  FloorSTD: SINGLE,
  FloorWTD: SINGLE,
  FloorUValue: SINGLE,
  FloorLength: SINGLE,
  FloorWidth: SINGLE,
  FloorPerimeter: SINGLE,
  RoofDescription: TEXT,
  RoofConstructionMaterial: TEXT,
  RoofCategory: INT,
  RoofCLTDIndex: INT,
  RoofDirection: INT,
  RoofOptions: TEXT,
  RoofSTD: SINGLE,
  RoofWTD: SINGLE,
  RoofUValue: SINGLE,
  RoofLength: SINGLE,
  RoofWidth: SINGLE,
  WallDescription: TEXT,
  WallConstructionMaterial: TEXT,
  WallGroupCode: TEXT,
  WallCategory: INT,
  WallAboveGradeUValue: SINGLE,
  WallSTD: SINGLE,
  WallWTD: SINGLE,
  WallUValue: SINGLE,
  WallLength: SINGLE,
  WallHeight: SINGLE,
  WallDirection: INT,
  GlassDescription: TEXT,
  GlassConstructionMaterial: TEXT,
  GlassGlazingArrangement: INT,
  GlassExternalShadeScreenCoverage: SINGLE,
  GlassInternalShadeScreenType: INT,
  GlassInternalShadeScreenCoverage: SINGLE,
  GlassInsectScreenType: INT,
  GlassInsectScreenCoverage: SINGLE,
  GlassGeometryType: INT,
  GlassGroundReflectance: SINGLE,
  GlassSkyLight: BOOL,
  GlassOverhangProjection: SINGLE,
  GlassOverhangOffset: SINGLE,
  GlassUserShadeScreenCoefficient: SINGLE,
  GlassUserSkylightTilt: SINGLE,
  GlassUValue: SINGLE,
  GlassSHGC: SINGLE,
  GlassWidth: SINGLE,
  GlassHeight: SINGLE,
  GlassReference: INT,
  GlassOccurrences: INT,
  DoorDescription: TEXT,
  DoorConstructionMaterial: TEXT,
  DoorUValue: SINGLE,
  DoorWidth: SINGLE,
  DoorHeight: SINGLE,
  DoorReference: INT,
};

function encode(type: number, values: Values): Cell {
  const header = Buffer.alloc(16);
  header.writeInt32LE(values.length - 1, 0);
  header.writeUInt16LE(type, 4);
  header.writeUInt16LE(1, 6);
  header.writeInt32LE(values.length, 8);
  const cells = values.map((value) => {
    if (type === TEXT) {
      const text = Buffer.from(String(value), "latin1");
      const size = Buffer.alloc(2);
      size.writeUInt16LE(text.length);
      return Buffer.concat([size, text]);
    }
    const cell = Buffer.alloc(type === BOOL ? 2 : 4);
    if (type === SINGLE) cell.writeFloatLE(Number(value));
    else if (type === INT) cell.writeInt32LE(Number(value));
    else cell.writeInt16LE(Number(value));
    return cell;
  });
  return { base64: Buffer.concat([header, ...cells]).toString("base64") };
}

function decode(cell: Cell): unknown {
  if (cell === null || typeof cell !== "object") return cell;
  const bytes = Buffer.from(cell.base64, "base64");
  const type = bytes.readUInt16LE(4);
  let offset = 16;
  return Array.from({ length: bytes.readInt32LE(8) }, () => {
    const at = offset;
    if (type === TEXT) {
      offset += 2 + bytes.readUInt16LE(at);
      return bytes.toString("latin1", at + 2, offset);
    }
    offset += type === BOOL ? 2 : 4;
    if (type === SINGLE) return bytes.readFloatLE(at);
    return type === INT ? bytes.readInt32LE(at) : bytes.readInt16LE(at);
  });
}

const PLAIN: Record<string, Values> = {
  FloorDescription: ["Slab"],
  FloorConstructionMaterial: ["22A"],
  FloorCategory: [22],
  FloorOptions: ["c"],
  FloorUValue: [1.18],
  FloorLength: [180],
  FloorWidth: [1],
  FloorPerimeter: [22],
  RoofDescription: ["Attic"],
  RoofConstructionMaterial: ["16B"],
  RoofCategory: [16],
  RoofUValue: [0.029],
  RoofLength: [180],
  RoofWidth: [1.2],
  WallDescription: ["Brick", "Brick"],
  WallConstructionMaterial: ["12F", "12F"],
  WallGroupCode: ["D", "D"],
  WallCategory: [12],
  WallUValue: [0.065, 0.065],
  WallLength: [10, 12],
  WallHeight: [9, 9],
  WallDirection: [0, 2],
  GlassDescription: ["Low-E", "Low-E"],
  GlassConstructionMaterial: ["1D", "1D"],
  GlassUValue: [0.35, 0.35],
  GlassSHGC: [0.25, 0.25],
  GlassWidth: [3, 4],
  GlassHeight: [5, 5],
  GlassReference: [1, 2],
  GlassOccurrences: [1, 1],
  DoorDescription: ["Oak"],
  DoorConstructionMaterial: ["11J"],
  DoorUValue: [0.39],
  DoorWidth: [3],
  DoorHeight: [7],
  DoorReference: [1],
};
const CUSTOM: Record<string, Values> = {
  FloorRadiant: [-1],
  FloorSTD: [6],
  RoofDirection: [4],
  RoofSTD: [15],
  WallSTD: [20, 20],
  WallAboveGradeUValue: [0.11, 0.11],
  GlassOverhangProjection: [2.5, 2.5],
  GlassOverhangOffset: [1, 1],
  GlassInternalShadeScreenCoverage: [50, 50],
};
const PADDED: Record<string, Values> = {
  WallDescription: ["Brick", "Brick", "Brick"],
  WallConstructionMaterial: ["12F", "12F", "12F"],
  WallGroupCode: ["D", "D", "D"],
  WallUValue: [0.065, 0.065, 0.065],
  WallLength: [0, 10, 12],
  WallHeight: [9, 9, 9],
  WallDirection: [0, 0, 2],
  GlassReference: [3, 2],
  DoorReference: [2],
};
const blobs = (values: Record<string, Values>): Row =>
  Object.fromEntries(
    Object.entries(TYPES).map(([column, type]) => [
      column,
      encode(type, values[column] ?? PLAIN[column] ?? [type === TEXT ? "" : 0]),
    ]),
  );
const room = (Number: number, values: Record<string, Values>): Row => ({
  Number,
  Description: `Room ${Number}`,
  SystemNumber: 1,
  ZoneNumber: 1,
  Length: 12,
  Width: 15,
  Height: 9,
  PeopleNumber: 1,
  LightingWatts: 45,
  EquipmentSensible: 0,
  EquipmentLatent: 0,
  VentilationCFM: 20,
  Occurrences: 1,
  CalculationMode: 0,
  RoomNotes: `Notes ${Number}`,
  RoomNotesPlainText: `Notes ${Number}`,
  ...blobs(values),
});
const OVERHANG_ON_ONE = {
  GlassOverhangProjection: [2.5, 0],
  GlassWidth: [3, 3],
  GlassReference: [1, 1],
};

const scalars = {
  SystemNumber: "LONG",
  ZoneNumber: "LONG",
  Length: "DOUBLE",
  Width: "DOUBLE",
  Height: "DOUBLE",
  PeopleNumber: "LONG",
  LightingWatts: "DOUBLE",
  EquipmentSensible: "DOUBLE",
  EquipmentLatent: "DOUBLE",
  VentilationCFM: "DOUBLE",
  Occurrences: "LONG",
  CalculationMode: "LONG",
  RoomNotes: "LONGTEXT",
  RoomNotesPlainText: "LONGTEXT",
  ...Object.fromEntries(Object.keys(TYPES).map((column) => [column, "LONGBINARY"])),
};
const { Number: _number, Description: _description, ...defaultRoom } = room(0, {});
const TABLES = [
  {
    name: "Room",
    columns: { Identifier: "COUNTER", Number: "LONG", Description: "TEXT(255)", ...scalars },
    rows: [
      room(1, {}),
      room(2, CUSTOM),
      room(3, OVERHANG_ON_ONE),
      room(4, PADDED),
      room(5, { GlassOverhangProjection: [2.5, 0] }),
    ],
  },
  { name: "DefaultRoom", columns: scalars, rows: [defaultRoom] },
  {
    name: "System",
    columns: { Identifier: "COUNTER", Number: "LONG", Description: "TEXT(255)" },
    rows: [{ Number: 1, Description: "Sample system" }],
  },
  {
    name: "Project",
    columns: { ProjectTitle: "TEXT(50)" },
    rows: [{ ProjectTitle: "Sample house" }],
  },
  { name: "Client", columns: { ClientName: "TEXT(50)" }, rows: [{ ClientName: "Sample client" }] },
];

const windowsOnly = { concurrent: true, skip: process.platform !== "win32" };
describe("Updating a room in a load report", windowsOnly, () => {
  let base = "";
  let before: Row[] = [];
  let rooms: readonly Room[] = [];
  const readRooms = (path: string) =>
    (JSON.parse(fixture("-Path", path, "-Read", "Room")) as { rows: Row[] }).rows.toSorted(
      (a, b) => Number(a.Identifier) - Number(b.Identifier),
    );
  const values = (row: Row, column: string) => decode(row[column]!);

  beforeAll(() => {
    const folder = mkdtempSync(join(tmpdir(), "pe-rhvac-preserve-"));
    base = join(folder, "base.r10");
    writeFileSync(join(folder, "tables.json"), JSON.stringify(TABLES));
    fixture("-Path", base, "-TablesJson", join(folder, "tables.json"));
    before = readRooms(base);
    const table = (rows: object[]) => ({ rows });
    rooms = rhvacInputs(
      {
        tables: {
          Room: table(
            before.map((row) =>
              Object.fromEntries(Object.entries(row).map(([key, cell]) => [key, decode(cell)])),
            ),
          ),
          System: table([]),
          Results: table([]),
          Project: table([]),
          Client: table([]),
        },
      } as unknown as RhvacFile,
      "base.r10",
    ).rooms;
  }, 120_000);

  async function sync(request: Partial<RhvacSyncRequest>) {
    const folder = mkdtempSync(join(tmpdir(), "pe-rhvac-preserve-"));
    const targetPath = join(folder, "house.r10");
    copyFileSync(base, targetPath);
    const exit = await settleExit(
      Effect.gen(function* () {
        const runner = yield* RhvacRunner;
        return yield* runner.run({
          op: "sync",
          input: { targetPath, inserts: [], updates: [], ...request },
        });
      }).pipe(
        Effect.provide(
          desktopRhvacRunnerLayer({ installedRoot: null, sourceRoot: REPO, rootPath: folder }),
        ),
      ),
    );
    return { exit, targetPath };
  }

  async function update(number: number, edit: (room: Room) => Partial<Room>) {
    const current = rooms[number - 1]!;
    const { exit, targetPath } = await sync({ updates: [{ ...current, ...edit(current) }] });
    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
    const after = readRooms(targetPath);
    const changed = before.flatMap((row, index) =>
      Object.keys(row)
        .filter((column) => JSON.stringify(row[column]) !== JSON.stringify(after[index]![column]))
        .map((column) => `${index + 1}.${column}`),
    );
    return { changed, row: after[number - 1]!, log: (exit.value as RhvacSyncResult).log };
  }

  async function refusal(number: number, edit: (room: Room) => Partial<Room>) {
    const current = rooms[number - 1]!;
    const { exit, targetPath } = await sync({ updates: [{ ...current, ...edit(current) }] });
    if (!Exit.isFailure(exit)) throw Error("The update was accepted.");
    const error = Cause.squash(exit.cause);
    if (!(error instanceof RhvacError)) throw error;
    expect(error.code).toBe("invalid");
    expect(error.message).toMatch(new RegExp(`^REFUSED: room ${number} 'Room ${number}' .+\\.$`));
    expect(readFileSync(targetPath).equals(readFileSync(base))).toBe(true);
    expect(readdirSync(dirname(targetPath)).filter((name) => name.endsWith(".r10"))).toEqual([
      "house.r10",
    ]);
    return error.message;
  }

  const slow = 120_000;

  test.each([2, 3, 4])(
    "Changing the people in room %i changes nothing else in the file",
    async (number) => {
      const { changed, row, log } = await update(number, () => ({ people: 6 }));
      expect(changed).toEqual([`${number}.PeopleNumber`]);
      expect([row.PeopleNumber, row.Length, row.Width]).toEqual([6, 12, 15]);
      expect(log).not.toContain("Length and Width replaced");
    },
    slow,
  );

  test(
    "Resizing one row of each kind writes only those sizes and keeps the room's own overhangs and temperatures",
    async () => {
      const { changed, row } = await update(2, ({ floors, roofs, walls, glass }) => ({
        floors: [{ ...floors[0]!, exposedPerimeterFeet: 30 }],
        roofs: [{ ...roofs[0]!, areaMultiplier: 1.5 }],
        walls: [walls[0]!, { ...walls[1]!, lengthFeet: 14 }],
        glass: [{ ...glass[0]!, widthFeet: 6 }, glass[1]!],
      }));
      expect(changed.toSorted()).toEqual([
        "2.FloorPerimeter",
        "2.GlassWidth",
        "2.RoofWidth",
        "2.WallLength",
      ]);
      expect(values(row, "GlassWidth")).toEqual([6, 4]);
      expect(values(row, "WallLength")).toEqual([10, 14]);
      expect(values(row, "GlassOverhangProjection")).toEqual([2.5, 2.5]);
    },
    slow,
  );

  test(
    "Adding, removing or retyping a row that carries its own values is refused by name",
    async () => {
      const added = await refusal(2, ({ glass }) => ({ glass: [...glass, glass[1]!] }));
      expect(added).toContain("Glass [");
      expect(added).toContain("GlassOverhangProjection");
      expect(
        await refusal(2, ({ walls, glass }) => ({ walls: [...walls, walls[0]!], glass })),
      ).toMatch(/Wall \[WallAboveGradeUValue, WallSTD\]/);
      expect(await refusal(2, () => ({ roofs: [] }))).toMatch(/Roof \[RoofDirection, RoofSTD\]/);
    },
    slow,
  );

  test(
    "Adding a window to a room without its own values succeeds",
    async () => {
      const { changed, row } = await update(1, ({ glass }) => ({
        glass: [...glass, { ...glass[1]!, widthFeet: 2 }],
      }));
      expect(values(row, "GlassWidth")).toEqual([3, 4, 2]);
      expect(values(row, "GlassReference")).toEqual([1, 2, 2]);
      expect(changed.every((column) => column.startsWith("1.Glass"))).toBe(true);
    },
    slow,
  );

  test(
    "An unknown assembly is refused in an update and still becomes a reported zero row in a new room",
    async () => {
      const message = await refusal(1, ({ walls }) => ({
        walls: [{ ...walls[0]!, assembly: "Straw bale" }, walls[1]!],
      }));
      expect(message).toContain("Wall [WallDescription]: assembly 'Straw bale'");
      const { identifier: _identifier, ...insert } = rooms[0]!;
      const walls = insert.walls.map((wall) => ({ ...wall, assembly: "Straw bale" }));
      const { exit, targetPath } = await sync({ inserts: [{ ...insert, number: 9, walls }] });
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      expect((exit.value as RhvacSyncResult).assemblyFallbacks).toMatchObject([
        { roomNumber: 9, category: "walls", assemblies: ["Straw bale"] },
      ]);
      const added = readRooms(targetPath).at(-1)!;
      for (const column of ["WallLength", "GlassWidth", "DoorWidth"])
        expect(values(added, column)).toEqual([0]);
      expect(added.FloorLength).toEqual(before[0]!.FloorLength);
    },
    slow,
  );

  test(
    "A new area replaces the room's length and width and says so",
    async () => {
      const { changed, row, log } = await update(2, () => ({ areaSquareFeet: 200 }));
      expect(changed).toEqual(["2.Length", "2.Width"]);
      expect([row.Length, row.Width]).toEqual([200, 1]);
      expect(log).toContain("Length and Width replaced: 12 x 15 -> 200 x 1");
    },
    slow,
  );

  test(
    "Editing one of two same-type windows is refused while only one has an overhang",
    async () => {
      const overhang = /Glass \[GlassOverhangProjection\]/;
      expect(
        await refusal(3, ({ glass }) => ({
          glass: [glass[0]!, { ...glass[1]!, wallReference: 2 }],
        })),
      ).toMatch(overhang);
      expect(
        await refusal(5, ({ glass }) => ({
          glass: glass.map((pane) => ({ ...pane, wallReference: 3 - pane.wallReference })),
        })),
      ).toMatch(overhang);
    },
    slow,
  );

  test(
    "Swapping two walls is refused when it would carry an overhang to the other wall",
    async () => {
      const message = await refusal(5, ({ walls }) => ({
        walls: walls.map((wall, index) => ({ ...walls[1 - index]!, index1: wall.index1 })),
      }));
      expect(message).toMatch(/Glass \[GlassOverhangProjection\]/);
      const { changed } = await update(5, ({ walls }) => ({
        walls: [{ ...walls[0]!, lengthFeet: 11 }, walls[1]!],
      }));
      expect(changed).toEqual(["5.WallLength"]);
    },
    slow,
  );

  test(
    "Windows and doors keep pointing at their own walls around a zero-length wall row",
    async () => {
      const resized = await update(4, ({ glass }) => ({
        glass: glass.map((pane) => (pane.widthFeet === 3 ? { ...pane, widthFeet: 6 } : pane)),
      }));
      expect(resized.changed).toEqual(["4.GlassWidth"]);
      expect(values(resized.row, "GlassWidth")).toEqual([6, 4]);
      const moved = await update(4, ({ doors }) => ({
        doors: [{ ...doors[0]!, wallReference: 3 }],
      }));
      expect(moved.changed).toEqual(["4.DoorReference"]);
      expect(values(moved.row, "DoorReference")).toEqual([3]);
      const walled = await update(4, ({ walls }) => ({
        walls: [...walls, { ...walls[0]!, index1: 4, lengthFeet: 8 }],
      }));
      expect(values(walled.row, "WallLength")).toEqual([10, 12, 8]);
      expect(values(walled.row, "GlassReference")).toEqual([2, 1]);
      expect(values(walled.row, "DoorReference")).toEqual([1]);
      expect(walled.changed.filter((column) => !column.startsWith("4.Wall"))).toEqual([
        "4.GlassReference",
        "4.DoorReference",
      ]);
    },
    slow,
  );
});
