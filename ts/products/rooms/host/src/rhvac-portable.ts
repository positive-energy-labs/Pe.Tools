/**
 * Portable RHVAC operations & pure domain payload builders (zero `node:*`, zero `@pe/host-internal`).
 * Calls `@pe/host-core/contributions`'s `RhvacRunner` service tag directly.
 */
import type { ModelRoom, StagedRoomEdit } from "@pe/rooms-contract/takeoffs";
import { RhvacError, RhvacRunner, type RhvacRequest } from "@pe/host-core/contributions";
import { Refused } from "@pe/host-core";
import { Effect } from "effect";
import type {
  RhvacAssemblyCatalogData,
  RhvacExtractData,
  RhvacInsertRoomData,
  RhvacLaunchResult,
  RhvacListData,
  RhvacListRequest,
  RhvacPathRequest,
  RhvacSyncRequest,
  RhvacSyncResult,
  RhvacTakeoffData,
} from "@pe/rooms-contract/local-operations";

export const statusForRhvacError = (code: RhvacError["code"]): number => {
  switch (code) {
    case "unavailable":
      return 501;
    case "invalid":
      return 400;
    case "not-found":
      return 404;
    case "timeout":
      return 504;
    case "failed":
      return 500;
  }
};

const toRefusedRhvac = (error: RhvacError): Refused =>
  new Refused({
    problem: `rhvac.${error.code}`,
    status: statusForRhvacError(error.code),
    message: error.message,
  });

/** Portable RHVAC runner helper requiring `RhvacRunner` from `@pe/host-core/contributions`. */
export const runRhvacOp = <T>(request: RhvacRequest): Effect.Effect<T, Refused, RhvacRunner> =>
  Effect.gen(function* () {
    const runner = yield* RhvacRunner;
    return (yield* runner.run(request).pipe(Effect.mapError(toRefusedRhvac))) as T;
  });

/** Portable typed RHVAC operations requiring `RhvacRunner` directly in Effect `R`. */
export const rhvacRunnerOps = {
  open: (input: RhvacPathRequest) => runRhvacOp<RhvacExtractData>({ op: "open", input }),
  assemblies: (input: RhvacPathRequest) =>
    runRhvacOp<RhvacAssemblyCatalogData>({ op: "assemblies", input }),
  sync: (input: RhvacSyncRequest, expectedVersion?: string) =>
    runRhvacOp<RhvacSyncResult>({
      op: "sync",
      input,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    }),
  launch: (input: RhvacPathRequest) => runRhvacOp<RhvacLaunchResult>({ op: "launch", input }),
  list: (input: RhvacListRequest) => runRhvacOp<RhvacListData>({ op: "list", input }),
  takeoff: (input: RhvacPathRequest) => runRhvacOp<RhvacTakeoffData>({ op: "takeoff", input }),
} as const;

const WALL_ASSEMBLY =
  "R-3 insulated sheathing, R-13 closed cell sprayfoam in a 2x6 wood stud cavity, R-15 Fiberglass batt";
const ROOF_ASSEMBLY = "R49 closed cell sprayfoam in 2x14 joist cavity";
const FLOOR_ASSEMBLY =
  "R-19 open cell 1/2 lb. spray foam insulation, 5 inches in 2 x 10 joist cavity, any cover";

export function buildRhvacInsert(
  room: ModelRoom,
  number: number,
  systemNumber: number,
): RhvacInsertRoomData {
  if (!Number.isFinite(room.ceilingFt) || room.ceilingFt <= 0) {
    throw new Error(`room '${room.name}' has invalid ceiling height ${room.ceilingFt}`);
  }
  const height = room.ceilingFt;
  const outer = room.outer ?? [];
  const walls = outer.map(([x1, y1], index) => {
    const [x2, y2] = outer[(index + 1) % outer.length]!;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const octant = ((Math.round((angle + Math.PI / 2) / (Math.PI / 4)) % 8) + 8) % 8;
    return {
      index1: index + 1,
      assembly: WALL_ASSEMBLY,
      uValue: 0.036,
      lengthFeet: Math.hypot(x2 - x1, y2 - y1),
      heightFeet: height,
      direction: octant + 1,
    };
  });
  return {
    number,
    name: room.name,
    systemNumber,
    zoneNumber: 1,
    areaSquareFeet: room.sqft,
    ceilingHeightFeet: height,
    people: room.data!.people,
    lightingWatts: room.data!.lightingW,
    equipmentSensibleBtuh: room.data!.equipSensible,
    equipmentLatentBtuh: room.data!.equipLatent,
    ventilationCfm: room.data!.ventilationCfm,
    floors: [
      {
        assembly: FLOOR_ASSEMBLY,
        uValue: 0.051,
        areaSquareFeet: room.sqft,
        exposedPerimeterFeet: walls.reduce((sum, wall) => sum + wall.lengthFeet, 0),
      },
    ],
    roofs: [
      { assembly: ROOF_ASSEMBLY, uValue: 0.024, areaSquareFeet: room.sqft, areaMultiplier: 1.2 },
    ],
    walls,
    glass: [],
    doors: [],
  };
}

export function applyStaged<A extends Record<string, unknown>>(room: A, edit: StagedRoomEdit): A {
  const next = edit.next;
  return {
    ...room,
    ...(next.name === undefined ? {} : { name: next.name }),
    ...(next.ceilingFt === undefined ? {} : { ceilingHeightFeet: next.ceilingFt }),
    ...(next.people === undefined ? {} : { people: next.people }),
    ...(next.lightingW === undefined ? {} : { lightingWatts: next.lightingW }),
    ...(next.equipSensible === undefined ? {} : { equipmentSensibleBtuh: next.equipSensible }),
    ...(next.equipLatent === undefined ? {} : { equipmentLatentBtuh: next.equipLatent }),
    ...(next.ventilationCfm === undefined ? {} : { ventilationCfm: next.ventilationCfm }),
  };
}
