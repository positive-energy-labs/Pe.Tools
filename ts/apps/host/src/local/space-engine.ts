/**
 * Managed lifecycle and typed HTTP client for the out-of-proc `Pe.Space.Engine` spatial sidecar.
 *
 * Lives exclusively in `ts/apps/host/src/local/` so `@pe/host-core` remains 100% Worker-portable.
 * The child process starts lazily on first request, binds loopback-only on an ephemeral port
 * (`--port 0`), and is guaranteed to terminate when the owning Effect Scope closes.
 */
import { existsSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { join, resolve } from "node:path";
import { checkoutLayout } from "@pe/host-contracts/node/service-identity";
import { spawnHostChild } from "@pe/host-internal/host-child";
import { Context, Effect, Layer, Schema, Semaphore } from "effect";

export class SpaceEngineError extends Schema.TaggedError<SpaceEngineError>()("SpaceEngineError", {
  code: Schema.Literals(["unavailable", "startup-failed", "invalid-input", "http-error", "stale"]),
  status: Schema.Number,
  message: Schema.String,
}) {}

export interface SpaceEngineHealth {
  readonly ok: boolean;
  readonly pid: number;
  readonly worlds: number;
  readonly residentBytes: number;
  readonly maxBytes: number;
  readonly uptimeMs: number;
}

export interface SpaceEngineLoadResult {
  readonly worldKey: string;
  readonly revision: number;
  readonly elements: number;
  readonly triangles: number;
  readonly indexedTriangles: number;
  readonly loadMs: number;
  readonly bvhBuildMs: number;
  readonly residentBytes: number;
  readonly coverageComplete: boolean;
}

export interface SpaceEngineDeltaResult {
  readonly revision: number;
  readonly dirtyBoundsCount: number;
  readonly invalidatedRoutes: number;
  readonly updateMs: number;
}

export interface SpaceEngineService {
  readonly health: () => Effect.Effect<SpaceEngineHealth, SpaceEngineError>;
  readonly loadPsc1: (input: {
    readonly worldKey: string;
    readonly revision: number;
    readonly path: string;
    readonly sha256?: string;
  }) => Effect.Effect<SpaceEngineLoadResult, SpaceEngineError>;
  readonly loadSceneArtifact: (input: {
    readonly worldKey: string;
    readonly revision: number;
    readonly artifactId: string;
  }) => Effect.Effect<SpaceEngineLoadResult, SpaceEngineError>;
  readonly loadPseg: (input: {
    readonly worldKey: string;
    readonly revision: number;
    readonly segmentDir: string;
    readonly worksets: string | readonly number[];
    readonly placementMatrix?: readonly number[];
  }) => Effect.Effect<SpaceEngineLoadResult, SpaceEngineError>;
  readonly applyDelta: (input: {
    readonly worldKey: string;
    readonly newRevision: number;
    readonly uncertain?: boolean;
    readonly removedElementIds?: ReadonlyArray<string | number>;
    readonly upsertedElements?: ReadonlyArray<Record<string, unknown>>;
  }) => Effect.Effect<SpaceEngineDeltaResult, SpaceEngineError>;
  readonly deleteWorld: (worldKey: string) => Effect.Effect<boolean, SpaceEngineError>;
  readonly sweep: (input: {
    readonly worldKey: string;
    readonly polyline: ReadonlyArray<readonly [number, number, number]>;
    readonly widthFt: number;
    readonly heightFt: number;
    readonly clearanceFt: number;
    readonly maxWitnesses?: number;
  }) => Effect.Effect<unknown, SpaceEngineError>;
  readonly probe: (input: {
    readonly worldKey: string;
    readonly points: ReadonlyArray<readonly [number, number, number]>;
    readonly maxDistanceFt?: number;
  }) => Effect.Effect<unknown, SpaceEngineError>;
  readonly solveRoute: (input: {
    readonly worldKey: string;
    readonly corridor: readonly [number, number, number, number, number, number];
    readonly from: readonly [number, number, number];
    readonly to: readonly [number, number, number];
    readonly widthFt: number;
    readonly heightFt: number;
    readonly clearanceFt: number;
    readonly maxOptions?: number;
  }) => Effect.Effect<unknown, SpaceEngineError>;
  readonly steerRoute: (input: {
    readonly worldKey: string;
    readonly steerToken: string;
    readonly waypoint: readonly [number, number, number];
  }) => Effect.Effect<unknown, SpaceEngineError>;
}

export class SpaceEngineSidecar extends Context.Service<SpaceEngineSidecar, SpaceEngineService>()(
  "pe/SpaceEngineSidecar",
) {}

export interface SpaceEngineSidecarOptions {
  readonly sourceRoot: string | null;
  readonly rootPath: string;
  /** Optional override for `<stateRoot>/cache/space-scenes` (defaults to `join(rootPath, "cache", "space-scenes")`). */
  readonly spaceScenesDir?: string;
  /** Maximum resident RAM budget for the sidecar in MiB (default 768). */
  readonly maxMb?: number;
  /** Optional explicit command/args override for tests or custom packaging. */
  readonly launch?: {
    readonly command: string;
    readonly args: readonly string[];
  };
}

interface LiveProcess {
  readonly child: ChildProcess;
  readonly url: string;
  readonly pid: number;
}

const ARTIFACT_ID_RE = /^[a-f0-9]{64}$/;
const STARTUP_TIMEOUT_MS = 15_000;

function resolveSidecarLaunch(
  options: SpaceEngineSidecarOptions,
  maxMb: number,
): { readonly command: string; readonly args: readonly string[] } | null {
  const flags = ["--port", "0", "--max-mb", String(maxMb)];
  if (options.launch) {
    return { command: options.launch.command, args: [...options.launch.args, ...flags] };
  }
  const exeName = process.platform === "win32" ? "Pe.Space.Engine.exe" : "Pe.Space.Engine";
  const candidates: string[] = [];
  if (options.sourceRoot) {
    const projectDir = resolve(options.sourceRoot, checkoutLayout.dotnet, "Pe.Space.Engine");
    candidates.push(
      join(projectDir, "bin", "Release", "net8.0", exeName),
      join(projectDir, "bin", "Debug", "net8.0", exeName),
      join(projectDir, "bin", "Release", "net8.0", "Pe.Space.Engine.dll"),
      join(projectDir, "bin", "Debug", "net8.0", "Pe.Space.Engine.dll"),
    );
  }
  candidates.push(
    join(options.rootPath, "space-engine", exeName),
    join(options.rootPath, "space-engine", "Pe.Space.Engine.dll"),
  );
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (candidate.endsWith(".dll")) {
      return { command: "dotnet", args: [candidate, ...flags] };
    }
    return { command: candidate, args: flags };
  }
  return null;
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  await new Promise<void>((resolveExit) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveExit();
    };
    child.once("exit", done);
    child.once("error", done);
    try {
      child.kill();
    } catch {
      done();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
      done();
    }, 1500);
  });
}

async function spawnSidecarProcess(command: string, args: readonly string[]): Promise<LiveProcess> {
  const child = spawnHostChild("space-engine", command, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  return new Promise<LiveProcess>((resolveReady, rejectReady) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void stopProcess(child);
      rejectReady(new SpaceEngineError({ code: "startup-failed", status: 503, message }));
    };

    const timer = setTimeout(() => {
      fail(`Pe.Space.Engine did not report ready within ${STARTUP_TIMEOUT_MS}ms.`);
    }, STARTUP_TIMEOUT_MS);

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk.toString();
    });

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBuf += chunk.toString();
      const newline = stdoutBuf.indexOf("\n");
      if (newline === -1 || settled) return;
      const line = stdoutBuf.slice(0, newline).trim();
      try {
        const parsed = JSON.parse(line) as { ready?: unknown; url?: unknown; pid?: unknown };
        if (
          parsed.ready === true &&
          typeof parsed.url === "string" &&
          parsed.url.startsWith("http://127.0.0.1:")
        ) {
          settled = true;
          clearTimeout(timer);
          resolveReady({
            child,
            url: parsed.url,
            pid: typeof parsed.pid === "number" ? parsed.pid : (child.pid ?? 0),
          });
          return;
        }
        fail(`Unexpected Pe.Space.Engine readiness banner: ${line}`);
      } catch {
        fail(`Unreadable Pe.Space.Engine readiness banner: ${line}`);
      }
    });

    child.once("error", (error) => fail(`Failed to spawn Pe.Space.Engine: ${error.message}`));
    child.once("exit", (code, signal) => {
      if (!settled) {
        const detail = stderrBuf.trim() ? ` (${stderrBuf.trim()})` : "";
        fail(
          `Pe.Space.Engine exited before ready (code=${String(code)}, signal=${String(signal)})${detail}.`,
        );
      }
    });
  });
}

/**
 * Scoped desktop Layer owning a single lazy `Pe.Space.Engine` sidecar process.
 * Closing the owning Scope terminates the child cleanly so zero orphan processes remain.
 */
export function desktopSpaceEngineLayer(
  options: SpaceEngineSidecarOptions,
): Layer.Layer<SpaceEngineSidecar> {
  const maxMb = options.maxMb ?? 768;
  return Layer.effect(
    SpaceEngineSidecar,
    Effect.gen(function* () {
      const gate = Semaphore.makeUnsafe(1);
      let live: LiveProcess | null = null;
      let disposed = false;

      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          disposed = true;
          const current = live;
          live = null;
          if (current) await stopProcess(current.child);
        }),
      );

      const ensureStarted = Effect.fn("SpaceEngineSidecar.ensureStarted")(function* () {
        if (live && live.child.exitCode === null && !live.child.killed) {
          return live;
        }
        return yield* gate.withPermits(1)(
          Effect.gen(function* () {
            if (disposed) {
              return yield* new SpaceEngineError({
                code: "unavailable",
                status: 503,
                message: "Pe.Space.Engine sidecar has shut down.",
              });
            }
            if (live && live.child.exitCode === null && !live.child.killed) {
              return live;
            }
            const launch = resolveSidecarLaunch(options, maxMb);
            if (!launch) {
              return yield* new SpaceEngineError({
                code: "unavailable",
                status: 501,
                message:
                  "Pe.Space.Engine binary is not built yet. Build dotnet/Pe.Space.Engine/Pe.Space.Engine.csproj first.",
              });
            }
            const started = yield* Effect.tryPromise({
              try: () => spawnSidecarProcess(launch.command, launch.args),
              catch: (error) =>
                error instanceof SpaceEngineError
                  ? error
                  : new SpaceEngineError({
                      code: "startup-failed",
                      status: 503,
                      message: error instanceof Error ? error.message : String(error),
                    }),
            });
            started.child.once("exit", () => {
              if (live === started) live = null;
            });
            live = started;
            return started;
          }),
        );
      });

      const requestJson = <T>(
        method: "GET" | "POST" | "DELETE",
        path: string,
        body?: unknown,
      ): Effect.Effect<T, SpaceEngineError> =>
        Effect.gen(function* () {
          const proc = yield* ensureStarted();
          const response = yield* Effect.tryPromise({
            try: () =>
              fetch(`${proc.url}${path}`, {
                method,
                ...(body !== undefined
                  ? {
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify(body),
                    }
                  : {}),
              }),
            catch: (error) =>
              new SpaceEngineError({
                code: "http-error",
                status: 503,
                message: `Pe.Space.Engine request ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
              }),
          });
          if (response.status === 204) return undefined as T;
          const text = yield* Effect.tryPromise({
            try: () => response.text(),
            catch: (error) =>
              new SpaceEngineError({
                code: "http-error",
                status: 502,
                message: `Failed reading Pe.Space.Engine response: ${error instanceof Error ? error.message : String(error)}`,
              }),
          });
          const parsed = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
          if (!response.ok) {
            const errCode = typeof parsed.error === "string" ? parsed.error : "http-error";
            const detail =
              typeof parsed.detail === "string" ? `${errCode}: ${parsed.detail}` : errCode;
            return yield* new SpaceEngineError({
              code:
                response.status === 409 && errCode === "stale"
                  ? "stale"
                  : response.status === 400
                    ? "invalid-input"
                    : "http-error",
              status: response.status,
              message: detail,
            });
          }
          return parsed as T;
        });

      const loadPsc1: SpaceEngineService["loadPsc1"] = (input) =>
        requestJson<SpaceEngineLoadResult>("POST", "/worlds/load-psc1", input);

      return SpaceEngineSidecar.of({
        health: () => requestJson<SpaceEngineHealth>("GET", "/health"),
        loadPsc1,
        loadSceneArtifact: (input) => {
          if (!ARTIFACT_ID_RE.test(input.artifactId)) {
            return Effect.fail(
              new SpaceEngineError({
                code: "invalid-input",
                status: 400,
                message: "Invalid space scene artifactId (expected 64 lowercase hex characters).",
              }),
            );
          }
          const scenesDir =
            options.spaceScenesDir ?? join(options.rootPath, "cache", "space-scenes");
          const artifactPath = join(scenesDir, `${input.artifactId}.bin`);
          return loadPsc1({
            worldKey: input.worldKey,
            revision: input.revision,
            path: artifactPath,
            sha256: input.artifactId,
          });
        },
        loadPseg: (input) => requestJson<SpaceEngineLoadResult>("POST", "/worlds/load-pseg", input),
        applyDelta: (input) => requestJson<SpaceEngineDeltaResult>("POST", "/worlds/delta", input),
        deleteWorld: (worldKey) =>
          requestJson<void>("DELETE", `/worlds/${encodeURIComponent(worldKey)}`).pipe(
            Effect.as(true),
            Effect.catchIf(
              (err) => err.status === 404,
              () => Effect.succeed(false),
            ),
          ),
        sweep: (input) => requestJson<unknown>("POST", "/query/sweep", input),
        probe: (input) => requestJson<unknown>("POST", "/query/probe", input),
        solveRoute: (input) => requestJson<unknown>("POST", "/route/solve", input),
        steerRoute: (input) => requestJson<unknown>("POST", "/route/steer", input),
      });
    }),
  );
}
