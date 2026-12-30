import { productScratchPath } from "@pe/host-contracts/node/service-identity";
import { checkoutLayout } from "../desktop-config.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

import { runHostChild } from "@pe/host-internal/host-child";
import { LocalOpError } from "@pe/host-internal/local-error";
import {
  readDirectoryEntriesOrEmpty,
  readFileStringBomAwareOrEmpty,
  statOrNull,
} from "@pe/host-internal/local-files";
import type {
  RhvacInsertRoomData,
  RhvacLaunchResult,
  RhvacListData,
  RhvacListRequest,
  RhvacPathRequest,
  RhvacSyncRequest,
  RhvacSyncResult,
  RhvacTakeoffData,
} from "@pe/rooms-contract/local-operations";
import { Effect, FileSystem, Option } from "effect";
import { z } from "zod";
import { installedAppExecutable } from "./installed-app.ts";

export type RhvacRoots = {
  sourceRoot: string | null;
  installedRoot: string | null;
  rootPath: string;
};

const PS32_EXE = "C:\\Windows\\SysWOW64\\WindowsPowerShell\\v1.0\\powershell.exe";
const EXTRACT_TIMEOUT_MS = 120_000;
const SAVE_TIMEOUT_MS = 300_000;

function rhvacScriptDirectory(sourceRoot: string | null): string | null {
  return sourceRoot === null
    ? null
    : resolve(sourceRoot, checkoutLayout.dotnet, "Pe.Revit.Takeoff", "Rhvac");
}

const READABLE = /(\.(r10|rh10|rh9)|[\\/][0-9a-f]{64})$/i;
const TOOL_PROJECT = "Pe.Rhvac.Tool";
const TOOL_CONFIGURATION = "Debug.R25";
const TOOL_REFUSAL_STATUS = { "unreadable-report": 400, "reader-unavailable": 501 };
const toolRefusalSchema = z.object({
  error: z.string(),
  code: z.enum(["unreadable-report", "reader-unavailable"]),
});

export const rhvacHashDesktop = Effect.fnUntraced(function* (input: RhvacPathRequest) {
  const key = "rhvac.hash";
  if (!READABLE.test(input.path))
    return yield* invalid(key, `path must be an .r10, .rh10 or .rh9 file, got: ${input.path}`);
  yield* assertFile(key, input.path);
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs
    .readFile(input.path)
    .pipe(Effect.mapError((error) => new LocalOpError(key, describeError(error))));
  return createHash("sha256").update(bytes).digest("hex");
});

export const resolveRhvacTool = Effect.fnUntraced(function* (
  roots: Pick<RhvacRoots, "sourceRoot" | "installedRoot">,
) {
  const key = "rhvac.inspect";
  const { sourceRoot, installedRoot } = roots;
  if (installedRoot !== null)
    return yield* Effect.try({
      try: () => ({
        executable: installedAppExecutable(installedRoot, "rhvac"),
        owner: ["--lane", "installed", "--root", installedRoot],
      }),
      catch: (error) => new LocalOpError(key, describeError(error), 501),
    });
  if (sourceRoot === null)
    return yield* unavailable(
      key,
      `This host has neither an installed root nor a checkout to find ${TOOL_PROJECT} in.`,
    );
  const executable = join(
    sourceRoot,
    checkoutLayout.dotnet,
    TOOL_PROJECT,
    "bin",
    TOOL_CONFIGURATION,
    "net48",
    `${TOOL_PROJECT}.exe`,
  );
  if ((yield* statOrNull(executable, key))?.type !== "File")
    return yield* unavailable(
      key,
      `${TOOL_PROJECT} is not built at '${executable}'. Run: mise run build dotnet/${TOOL_PROJECT}/${TOOL_PROJECT}.csproj -c ${TOOL_CONFIGURATION}`,
    );
  return { executable, owner: ["--lane", "dev", "--root", sourceRoot] };
});

export const rhvacInspectDesktop = Effect.fnUntraced(function* (
  roots: RhvacRoots,
  input: RhvacPathRequest,
) {
  const key = "rhvac.inspect";
  if (process.platform !== "win32")
    return yield* unavailable(
      key,
      "Reading a load report needs Windows: its database opens only through the 32-bit Jet driver.",
    );
  const tool = yield* resolveRhvacTool(roots);
  const fs = yield* FileSystem.FileSystem;
  const requestPath = tempJsonPath(roots.rootPath, "inspect");
  const outputPath = tempJsonPath(roots.rootPath, "inspected");
  return yield* Effect.ensuring(
    Effect.gen(function* () {
      yield* fs
        .writeFileString(requestPath, JSON.stringify({ filePath: input.path }))
        .pipe(Effect.mapError((error) => new LocalOpError(key, describeError(error))));
      yield* runToExit(key, TOOL_PROJECT, EXTRACT_TIMEOUT_MS, tool.executable, [
        ...tool.owner,
        "inspect",
        "--input",
        requestPath,
        "--output",
        outputPath,
      ]);
      return yield* readJsonOutput(key, outputPath);
    }),
    Effect.all([removeQuietly(requestPath), removeQuietly(outputPath)]),
  );
});

export const rhvacSyncDesktop = Effect.fnUntraced(function* (
  roots: RhvacRoots,
  input: RhvacSyncRequest,
  expectedVersion?: string,
) {
  const key = "rhvac.sync";
  yield* assertR10File(key, input.targetPath);
  if (input.inserts.length === 0 && input.updates.length === 0 && !input.deleteUntouchedSeedRoom)
    return yield* invalid(key, "sync carries no inserts, no updates, and no seed-room deletion.");

  const systems = input.systems ?? [];
  const knownSystems = new Set(systems.map((system) => system.number));
  for (const room of [...input.inserts, ...input.updates])
    if (systems.length > 0 && !knownSystems.has(room.systemNumber))
      return yield* invalid(
        key,
        `room ${room.number} references system ${room.systemNumber}, which is not in the request's systems list [${[...knownSystems].join(", ")}]. List it (existing systems are left untouched) or fix the room.`,
      );

  const payload = yield* Effect.try({
    try: () => ({
      systems: systems.map((system) => ({ Number: system.number, Name: system.name })),
      inserts: input.inserts.map((room) => toLaneRoom(key, room)),
      updates: input.updates.map((room) => ({
        Identifier: room.identifier,
        ...toLaneRoom(key, room),
      })),
      deletes: [],
      deleteUntouchedSeedRoom: input.deleteUntouchedSeedRoom === true,
    }),
    catch: (error) =>
      error instanceof LocalOpError ? error : new LocalOpError(key, describeError(error)),
  });

  const fs = yield* FileSystem.FileSystem;
  const syncPath = tempJsonPath(roots.rootPath, "sync");
  const resultPath = tempJsonPath(roots.rootPath, "sync-result");
  yield* fs
    .writeFileString(syncPath, JSON.stringify(payload))
    .pipe(Effect.mapError((error) => new LocalOpError(key, describeError(error))));

  return yield* Effect.ensuring(
    Effect.gen(function* () {
      const log = yield* runRhvacScript(
        roots.sourceRoot,
        key,
        "sync-rhvac.ps1",
        [
          "-Target",
          input.targetPath,
          "-Scratch",
          productScratchPath(roots.rootPath),
          "-SyncJson",
          syncPath,
          "-ResultJson",
          resultPath,
          ...(expectedVersion ? ["-ExpectedVersion", expectedVersion] : []),
          ...(input.whatIf ? ["-WhatIf"] : []),
        ],
        SAVE_TIMEOUT_MS,
      );
      const result = (yield* readJsonOutput(key, resultPath)) as RhvacSyncResult;
      return {
        targetPath: result.targetPath,
        backupPath: result.backupPath ?? null,
        swapped: result.swapped,
        fileIdentity: result.fileIdentity,
        systems: result.systems,
        insertedRooms: result.insertedRooms,
        updated: result.updated,
        seedRoom: result.seedRoom,
        assemblyFallbacks: result.assemblyFallbacks,
        roomsBefore: result.roomsBefore,
        roomsAfter: result.roomsAfter,
        log,
      } satisfies RhvacSyncResult;
    }),
    Effect.all([removeQuietly(syncPath), removeQuietly(resultPath)]),
  );
});

export const rhvacLaunchDesktop = Effect.fnUntraced(function* (
  input: RhvacPathRequest,
  launch?: (path: string) => Promise<void>,
) {
  const key = "rhvac.launch";
  yield* assertR10File(key, input.path);
  if (launch) {
    yield* Effect.tryPromise({
      try: () => launch(input.path),
      catch: (error) => new LocalOpError(key, describeError(error)),
    });
    return { path: input.path, launched: true, simulated: true } as RhvacLaunchResult;
  }
  const { exitCode } = yield* runHostChild("cmd.exe", ["/c", "start", "", input.path]).pipe(
    Effect.mapError((error) => new LocalOpError(key, describeError(error))),
  );
  if (exitCode !== 0)
    return yield* Effect.fail(
      new LocalOpError(key, `the shell refused to open ${input.path} (exit ${exitCode})`),
    );
  return { path: input.path, launched: true } satisfies RhvacLaunchResult;
});

export const rhvacListDesktop = Effect.fnUntraced(function* (input: RhvacListRequest) {
  const key = "rhvac.list";
  const exists = (yield* statOrNull(input.dir, key))?.type === "Directory";
  const entries = exists ? yield* readDirectoryEntriesOrEmpty(input.dir, key) : [];
  const files = entries
    .filter((entry) => entry.info.type === "File" && entry.name.toLowerCase().endsWith(".r10"))
    .map((entry) => ({
      name: entry.name,
      path: join(input.dir, entry.name),
      modifiedUnixMs: Option.getOrUndefined(entry.info.mtime)?.getTime() ?? 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { dir: input.dir, exists, files } satisfies RhvacListData;
});

export const rhvacTakeoffDesktop = Effect.fnUntraced(function* (input: RhvacPathRequest) {
  const key = "rhvac.takeoff";
  if (!input.path.toLowerCase().endsWith(".r10"))
    return yield* invalid(key, `path must be the .r10 file path, got: ${input.path}`);
  const projectDir = dirname(input.path);
  const takeoffDir = join(projectDir, "takeoff");
  const entries = yield* readDirectoryEntriesOrEmpty(takeoffDir, key);
  const tsvNames = entries
    .filter((entry) => entry.info.type === "File" && entry.name.toLowerCase().endsWith(".tsv"))
    .map((entry) => entry.name)
    .sort();
  const tsvs = yield* Effect.all(
    tsvNames.map((name) =>
      readFileStringBomAwareOrEmpty(join(takeoffDir, name), key).pipe(
        Effect.map((text) => ({
          name,
          text,
          sha256: createHash("sha256").update(text, "utf8").digest("hex"),
        })),
      ),
    ),
  );
  const roomMapText = yield* readFileStringBomAwareOrEmpty(join(projectDir, "room-map.json"), key);
  const roomMap =
    roomMapText.length === 0
      ? null
      : ((yield* parseJson(key, roomMapText, "room-map.json")) as RhvacTakeoffData["roomMap"]);
  return {
    tsvs: tsvs.filter((file) => file.text.length > 0),
    roomMap,
  } satisfies RhvacTakeoffData;
});

function toLaneRoom(key: string, room: RhvacInsertRoomData) {
  const wallOrdinals = new Set(room.walls.map((wall) => wall.index1));
  for (const [category, openings] of [
    ["glass", room.glass],
    ["doors", room.doors],
  ] as const) {
    for (const opening of openings)
      if (!wallOrdinals.has(opening.wallReference))
        throw new LocalOpError(
          key,
          `room ${room.number}: ${category} references wall ordinal ${opening.wallReference}, but the room's walls are [${[...wallOrdinals].join(", ")}]. Fix the reference before saving.`,
          400,
        );
  }
  return {
    Number: room.number,
    Name: room.name,
    AreaSquareFeet: room.areaSquareFeet,
    CeilingHeightFeet: room.ceilingHeightFeet,
    SystemNumber: room.systemNumber,
    ZoneNumber: room.zoneNumber,
    InternalLoads: {
      People: room.people,
      LightingWatts: room.lightingWatts,
      SensibleEquipmentBtuh: room.equipmentSensibleBtuh,
      LatentEquipmentBtuh: room.equipmentLatentBtuh,
      VentilationCfm: room.ventilationCfm,
    },
    Floors: room.floors.map((floor) => ({
      Assembly: { Name: floor.assembly, UValue: floor.uValue },
      AreaSquareFeet: floor.areaSquareFeet,
      ExposedPerimeterFeet: floor.exposedPerimeterFeet,
    })),
    Roofs: room.roofs.map((roof) => ({
      Assembly: { Name: roof.assembly, UValue: roof.uValue },
      AreaSquareFeet: roof.areaSquareFeet,
      AreaMultiplier: roof.areaMultiplier,
    })),
    Walls: room.walls.map((wall) => ({
      Assembly: { Name: wall.assembly, UValue: wall.uValue },
      LengthFeet: wall.lengthFeet,
      HeightFeet: wall.heightFeet,
      Direction: wall.direction,
      Windows: room.glass
        .filter((glass) => glass.wallReference === wall.index1)
        .map((glass) => ({
          Assembly: { Name: glass.assembly, UValue: glass.uValue },
          WidthFeet: glass.widthFeet,
          HeightFeet: glass.heightFeet,
          SolarHeatGainCoefficient: glass.shgc,
          Occurrences: glass.occurrences,
        })),
      Doors: room.doors
        .filter((door) => door.wallReference === wall.index1)
        .map((door) => ({
          Assembly: { Name: door.assembly, UValue: door.uValue },
          WidthFeet: door.widthFeet,
          HeightFeet: door.heightFeet,
        })),
    })),
  };
}

const runRhvacScript = Effect.fnUntraced(function* (
  sourceRoot: string | null,
  key: string,
  scriptName: string,
  scriptArgs: readonly string[],
  timeoutMs: number,
) {
  const scriptDirectory = rhvacScriptDirectory(sourceRoot);
  if (scriptDirectory === null)
    return yield* Effect.fail(
      new LocalOpError(
        key,
        "rhvac.* ops spawn the repo's 32-bit Jet scripts (dotnet/Pe.Revit.Takeoff/Rhvac); this host has no source root, so the lane is unavailable on the installed lane.",
        501,
      ),
    );
  const scriptPath = join(scriptDirectory, scriptName);
  if ((yield* statOrNull(scriptPath, key))?.type !== "File")
    return yield* Effect.fail(new LocalOpError(key, `script not found: ${scriptPath}`));
  if ((yield* statOrNull(PS32_EXE, key))?.type !== "File")
    return yield* Effect.fail(
      new LocalOpError(
        key,
        `32-bit PowerShell not found at ${PS32_EXE}; the Jet 3.5 driver only loads in a 32-bit process.`,
      ),
    );

  return yield* runToExit(key, scriptName, timeoutMs, PS32_EXE, [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath,
    ...scriptArgs,
  ]);
});

const runToExit = Effect.fnUntraced(function* (
  key: string,
  name: string,
  timeoutMs: number,
  command: string,
  args: readonly string[],
) {
  const outcome = yield* Effect.timeout(runHostChild(command, args, { all: true }), timeoutMs).pipe(
    Effect.mapError(
      (error) =>
        new LocalOpError(
          key,
          isTimeout(error)
            ? `${name} timed out after ${Math.round(timeoutMs / 1000)}s and was stopped.`
            : `${name} failed: ${describeError(error)}`,
        ),
    ),
  );
  if (outcome.exitCode !== 0) {
    const refusal = toolRefusal(outcome.stderr);
    if (refusal)
      return yield* Effect.fail(
        new LocalOpError(key, refusal.error, TOOL_REFUSAL_STATUS[refusal.code]),
      );
    return yield* Effect.fail(
      new LocalOpError(key, `${name} exited ${outcome.exitCode}: ${tailOf(outcome.output)}`),
    );
  }
  return outcome.output;
});

function toolRefusal(stderr: string) {
  try {
    return toolRefusalSchema.safeParse(JSON.parse(stderr)).data;
  } catch {
    return undefined;
  }
}

const assertR10File = Effect.fnUntraced(function* (key: string, path: string) {
  if (!path.toLowerCase().endsWith(".r10"))
    return yield* invalid(key, `path must be an .r10 file, got: ${path}`);
  yield* assertFile(key, path);
});

const assertFile = Effect.fnUntraced(function* (key: string, path: string) {
  if ((yield* statOrNull(path, key))?.type !== "File")
    return yield* Effect.fail(
      new LocalOpError(key, `${extname(path)} file not found: ${path}`, 404),
    );
});

const readJsonOutput = Effect.fnUntraced(function* (key: string, path: string) {
  const text = yield* readFileStringBomAwareOrEmpty(path, key);
  if (text.length === 0)
    return yield* Effect.fail(
      new LocalOpError(key, `script reported success but wrote no output at ${path}`),
    );
  return yield* parseJson(key, text, path);
});

const parseJson = Effect.fnUntraced(function* (key: string, text: string, label: string) {
  return yield* Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (error) => new LocalOpError(key, `${label} is not valid JSON: ${describeError(error)}`),
  });
});

function tempJsonPath(rootPath: string, purpose: string): string {
  const scratch = productScratchPath(rootPath);
  mkdirSync(scratch, { recursive: true });
  return join(scratch, `pe-rhvac-${purpose}-${randomUUID()}.json`);
}

function removeQuietly(path: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(path).pipe(Effect.ignore);
  });
}

function unavailable(key: string, note: string) {
  return Effect.fail(new LocalOpError(key, note, 501));
}

function invalid(key: string, note: string) {
  return Effect.fail(new LocalOpError(key, note, 400));
}

function tailOf(output: string): string {
  const trimmed = output.trim();
  return trimmed.length > 2000 ? `…${trimmed.slice(-2000)}` : trimmed;
}

function isTimeout(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "_tag" in error && error._tag === "TimeoutError"
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
