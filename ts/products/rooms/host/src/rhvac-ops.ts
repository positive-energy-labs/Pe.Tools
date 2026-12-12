/**
 * Portable RHVAC operations over `@pe/host-core`'s `RhvacRunner` contribution service
 * (ADR 0072, Seam 3). Zero `node:*` imports — the desktop shell (`apps/host/src/local/contributions.ts`)
 * supplies the Windows 32-bit Jet / PowerShell implementation via `RhvacRunner`; cloud and non-Windows
 * shells supply `RhvacRunner.unavailable`.
 */
import { RhvacError, RhvacRunner, type RhvacOp } from "@pe/host-core/contributions";
import { LocalOpError } from "@pe/host-internal/local-error";
import { Effect, Option } from "effect";
import type {
  RhvacAssemblyCatalogData,
  RhvacExtractData,
  RhvacLaunchResult,
  RhvacListData,
  RhvacListRequest,
  RhvacPathRequest,
  RhvacSyncRequest,
  RhvacSyncResult,
  RhvacTakeoffData,
} from "@pe/rooms-contract/local-operations";
import {
  applyStaged,
  buildRhvacInsert,
  rhvacRunnerOps,
  runRhvacOp,
  statusForRhvacError,
} from "./rhvac-portable.ts";

export { applyStaged, buildRhvacInsert, rhvacRunnerOps, runRhvacOp };

/** Legacy roots type retained for desktop adapter compatibility. */
export type RhvacRoots = { sourceRoot: string | null; rootPath: string };
export type RhvacOverrides = {
  openFile?: (path: string) => Promise<RhvacExtractData>;
  syncFile?: (input: RhvacSyncRequest, expectedVersion: string) => Promise<RhvacSyncResult>;
};

const toLocalOpError = (key: string, error: RhvacError): LocalOpError =>
  new LocalOpError(key, error.message, statusForRhvacError(error.code));

const runOptionalRhvac = <T>(
  op: RhvacOp,
  input: unknown,
  expectedVersion?: string,
): Effect.Effect<T, LocalOpError> =>
  Effect.gen(function* () {
    const key = `rhvac.${op}`;
    const runner = yield* Effect.serviceOption(RhvacRunner);
    if (Option.isNone(runner)) {
      return yield* Effect.fail(
        new LocalOpError(key, "RHVAC runs only on the desktop host's 32-bit Jet lane.", 501),
      );
    }
    return (yield* runner.value
      .run({ op, input, ...(expectedVersion === undefined ? {} : { expectedVersion }) })
      .pipe(Effect.mapError((err) => toLocalOpError(key, err)))) as T;
  });

export const rhvacOpen = (
  _roots: RhvacRoots,
  input: RhvacPathRequest,
): Effect.Effect<RhvacExtractData, LocalOpError> =>
  runOptionalRhvac<RhvacExtractData>("open", input);

export const rhvacAssemblies = (
  _roots: RhvacRoots,
  input: RhvacPathRequest,
): Effect.Effect<RhvacAssemblyCatalogData, LocalOpError> =>
  runOptionalRhvac<RhvacAssemblyCatalogData>("assemblies", input);

export const rhvacSync = (
  _roots: RhvacRoots,
  input: RhvacSyncRequest,
  expectedVersion?: string,
): Effect.Effect<RhvacSyncResult, LocalOpError> =>
  Effect.gen(function* () {
    const key = "rhvac.sync";
    if (
      input.inserts.length === 0 &&
      input.updates.length === 0 &&
      !input.deleteUntouchedSeedRoom
    ) {
      return yield* Effect.fail(
        new LocalOpError(
          key,
          "sync carries no inserts, no updates, and no seed-room deletion.",
          400,
        ),
      );
    }
    const systems = input.systems ?? [];
    const knownSystems = new Set(systems.map((system) => system.number));
    for (const room of [...input.inserts, ...input.updates]) {
      if (systems.length > 0 && !knownSystems.has(room.systemNumber)) {
        return yield* Effect.fail(
          new LocalOpError(
            key,
            `room ${room.number} references system ${room.systemNumber}, which is not in the request's systems list [${[...knownSystems].join(", ")}]. List it (existing systems are left untouched) or fix the room.`,
            400,
          ),
        );
      }
    }
    return yield* runOptionalRhvac<RhvacSyncResult>("sync", input, expectedVersion);
  });

export const rhvacLaunch = (
  input: RhvacPathRequest,
  launch?: (path: string) => Promise<void>,
): Effect.Effect<RhvacLaunchResult, LocalOpError> =>
  launch
    ? Effect.tryPromise({
        try: async () => {
          await launch(input.path);
          return { path: input.path, launched: true, simulated: true } as RhvacLaunchResult;
        },
        catch: (error) =>
          new LocalOpError("rhvac.launch", error instanceof Error ? error.message : String(error)),
      })
    : runOptionalRhvac<RhvacLaunchResult>("launch", input);

export const rhvacList = (input: RhvacListRequest): Effect.Effect<RhvacListData, LocalOpError> =>
  runOptionalRhvac<RhvacListData>("list", input);

export const rhvacTakeoff = (
  input: RhvacPathRequest,
): Effect.Effect<RhvacTakeoffData, LocalOpError> =>
  runOptionalRhvac<RhvacTakeoffData>("takeoff", input);
