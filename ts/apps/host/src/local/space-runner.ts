import {
  SpaceRunner,
  SpaceRunnerError,
  type SpaceRunnerChunk,
  type SpaceRunnerRequest,
} from "@pe/host-core";
import { execHostFile, spawnHostChild, type ChildProcess } from "@pe/host-internal/host-child";
import { Effect, Layer } from "effect";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { DesktopHostConfigValue } from "../desktop-config.ts";

const FRAME_MAGIC = new Uint8Array([0x50, 0x45, 0x53, 0x52]); // "PESR"
const PROTOCOL_VERSION = 1;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_CHUNK_COUNT = 100_000;
const MAX_SINGLE_CHUNK_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_PAYLOAD_BYTES = 256 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 250;
const KILL_DEADLINE_MS = 5_000;
const MAX_CONSECUTIVE_CRASHES = 3;

const textEncoder = new TextEncoder();

export interface SpaceRunnerCommand {
  readonly executable: string;
  readonly args?: ReadonlyArray<string>;
}

export interface DesktopSpaceRunnerOptions {
  /** Desktop host lane and roots for verified installed-root binary resolution. */
  readonly config?: Pick<DesktopHostConfigValue, "lane" | "installedRoot" | "sourceRoot"> & {
    readonly rootPath?: string;
  };
  /** Explicit runner command override for dev/test harnesses (never searched via PATH or cwd). */
  readonly command?: SpaceRunnerCommand;
  /** Optional explicit separate-process IFC helper command for dev/test harnesses (never resolved via env vars, PATH, or cwd). */
  readonly ifcHelper?: SpaceRunnerCommand;
  /** Optional private staging directory passed to `Pe.Space.Runner --serve --staging-root`. */
  readonly stagingRoot?: string;
  /** Default per-request execution timeout in milliseconds (bounded; defaults to 30_000). */
  readonly defaultTimeoutMs?: number;
  /** Maximum consecutive unexpected crashes before failing closed (defaults to 3). */
  readonly maxConsecutiveCrashes?: number;
  /** Optional hook invoked immediately after child spawn with the OS child PID (for observability/tests). */
  readonly onSpawn?: (pid: number) => void;
}

interface PayloadsManifest {
  readonly payloads?: ReadonlyArray<{
    readonly type?: unknown;
    readonly name?: unknown;
    readonly entry?: unknown;
  }>;
}

const runnerErr = (
  code: SpaceRunnerError["code"],
  message: string,
  extra?: { stderr?: string; exitCode?: number },
) => new SpaceRunnerError({ code, message, ...extra });

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveInstalledPayloadEntry(
  root: string,
  manifestPath: string,
  payloadName: string,
  subdir: string,
): string | SpaceRunnerError {
  let manifest: PayloadsManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PayloadsManifest;
  } catch (error) {
    return runnerErr(
      "unavailable",
      `Installed root '${root}' has unreadable product.payloads.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const payload = Array.isArray(manifest.payloads)
    ? manifest.payloads.find((p) => p?.type === "VersionedApp" && p?.name === payloadName)
    : undefined;
  const entry = typeof payload?.entry === "string" ? payload.entry.trim() : "";
  if (
    !entry ||
    isAbsolute(entry) ||
    entry.includes("..") ||
    entry.includes("/") ||
    entry.includes("\\")
  ) {
    return runnerErr(
      "unavailable",
      `Installed root '${root}' product.payloads.json is missing a valid VersionedApp:${payloadName} entry.`,
    );
  }
  const installedExe = resolve(root, "bin", subdir, entry);
  const rel = relative(root, installedExe);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return runnerErr(
      "unavailable",
      `Resolved ${payloadName} path escapes installed root '${root}'.`,
    );
  }
  return installedExe;
}

/**
 * Resolve the optional separate-process IfcOpenShell helper command without EVER reading
 * environment variables, searching `PATH`, or reading `cwd`.
 * - Explicit programmatic `ifcHelper`: requires an absolute path to an existing file.
 * - Installed lane: resolves ONLY `<installedRoot>/product.payloads.json` `VersionedApp:ifc-helper`
 *   under `<installedRoot>/bin/ifc-helper/<entry>` (and for `.py` scripts requires a co-located
 *   bundled Python executable inside `<installedRoot>/bin/ifc-helper/`).
 * - Returns `null` when unavailable so `Pe.Space.Runner` runs C# fast-path + explicit native fallback.
 */
export function resolveIfcHelperCommand(
  options: Pick<DesktopSpaceRunnerOptions, "config" | "ifcHelper">,
): SpaceRunnerCommand | null {
  if (options.ifcHelper) {
    const exe = options.ifcHelper.executable;
    if (!exe || !isAbsolute(exe) || !isExistingFile(exe)) return null;
    return { executable: exe, args: options.ifcHelper.args ?? [] };
  }

  const config = options.config;
  if (!config || config.lane !== "installed") return null;
  if (!config.installedRoot || !isAbsolute(config.installedRoot)) return null;

  const root = resolve(config.installedRoot);
  const manifestPath = join(root, "product.payloads.json");
  if (!isExistingFile(manifestPath)) return null;

  const entryPath = resolveInstalledPayloadEntry(root, manifestPath, "ifc-helper", "ifc-helper");
  if (entryPath instanceof SpaceRunnerError || !isExistingFile(entryPath)) return null;

  if (entryPath.toLowerCase().endsWith(".py")) {
    const helperDir = resolve(root, "bin", "ifc-helper");
    const bundledPythons =
      process.platform === "win32"
        ? [join(helperDir, "python", "python.exe"), join(helperDir, "python.exe")]
        : [join(helperDir, "python", "bin", "python3"), join(helperDir, "python3")];
    const runtime = bundledPythons.find((candidate) => {
      const rel = relative(helperDir, candidate);
      return !!rel && !rel.startsWith("..") && !isAbsolute(rel) && isExistingFile(candidate);
    });
    if (!runtime) return null;
    return { executable: runtime, args: ["-I", entryPath] };
  }

  return { executable: entryPath, args: [] };
}

/**
 * Resolve the `Pe.Space.Runner` executable without EVER falling back to `cwd`, `PATH`, or an
 * unverified checkout.
 * - Explicit `command` (dev/test harnesses): requires an absolute path to an existing file.
 * - Installed lane: reads `<installedRoot>/product.payloads.json` and resolves ONLY its declared
 *   `VersionedApp` `"space"` entry under `<installedRoot>/bin/space/<entry>` — zero repo-relative paths.
 * - Dev lane without explicit `command`: checks only `<sourceRoot>/dotnet/Pe.Space.Runner/bin/...`.
 */
export function resolveSpaceRunnerExecutable(
  options: Pick<DesktopSpaceRunnerOptions, "config" | "command">,
): Effect.Effect<SpaceRunnerCommand, SpaceRunnerError> {
  return Effect.sync(() => {
    if (options.command) {
      const exe = options.command.executable;
      if (!exe || !isAbsolute(exe)) {
        return runnerErr(
          "unavailable",
          `Space runner command must be an absolute path, got '${exe}'.`,
        );
      }
      if (!isExistingFile(exe)) {
        return runnerErr("unavailable", `Space runner executable not found at '${exe}'.`);
      }
      return { executable: exe, args: options.command.args ?? [] } satisfies SpaceRunnerCommand;
    }

    const config = options.config;
    if (!config) {
      return runnerErr(
        "unavailable",
        "Desktop host configuration is required to locate Pe.Space.Runner.",
      );
    }

    if (config.lane === "installed") {
      if (!config.installedRoot || !isAbsolute(config.installedRoot)) {
        return runnerErr(
          "unavailable",
          "Installed host has no verified installed root for Pe.Space.Runner.",
        );
      }
      const root = resolve(config.installedRoot);
      const manifestPath = join(root, "product.payloads.json");
      if (!isExistingFile(manifestPath)) {
        return runnerErr(
          "unavailable",
          `Installed root '${root}' is missing product.payloads.json; refusing to search PATH or cwd.`,
        );
      }
      const resolvedExe = resolveInstalledPayloadEntry(root, manifestPath, "space", "space");
      if (resolvedExe instanceof SpaceRunnerError) return resolvedExe;
      if (!isExistingFile(resolvedExe)) {
        return runnerErr("unavailable", `Installed Pe.Space.Runner not found at '${resolvedExe}'.`);
      }
      return { executable: resolvedExe, args: [] } satisfies SpaceRunnerCommand;
    }

    if (config.sourceRoot && isAbsolute(config.sourceRoot)) {
      const binaryName = process.platform === "win32" ? "Pe.Space.Runner.exe" : "Pe.Space.Runner";
      for (const cfg of ["Release", "Debug"]) {
        const candidate = join(
          config.sourceRoot,
          "dotnet",
          "Pe.Space.Runner",
          "bin",
          cfg,
          "net8.0",
          binaryName,
        );
        if (isExistingFile(candidate)) {
          return { executable: candidate, args: [] } satisfies SpaceRunnerCommand;
        }
      }
    }

    return runnerErr(
      "unavailable",
      "Built Pe.Space.Runner binary was not found in the configured checkout.",
    );
  }).pipe(
    Effect.flatMap((result) =>
      result instanceof SpaceRunnerError ? Effect.fail(result) : Effect.succeed(result),
    ),
  );
}

/**
 * Encode one versioned length-framed `PESR` v1 stdin payload:
 * `[4B "PESR"][u32 version=1][u32 jsonLen][jsonUtf8][u32 chunkCount]` followed by
 * `chunkCount` records of `[u32 64][64B lowercase sha256 ascii][u32 chunkLen][chunkBytes]`.
 */
export function encodeSpaceReplayFrame(
  request: unknown,
  chunks: ReadonlyArray<SpaceRunnerChunk>,
): Effect.Effect<Uint8Array, SpaceRunnerError> {
  return Effect.try({
    try: () => {
      if (chunks.length > MAX_CHUNK_COUNT) {
        throw runnerErr(
          "invalid",
          `Chunk count ${chunks.length} exceeds maximum ${MAX_CHUNK_COUNT}.`,
        );
      }
      const jsonText = JSON.stringify(request);
      if (typeof jsonText !== "string" || jsonText.length === 0) {
        throw runnerErr(
          "invalid",
          "Space replay request must serialize to a non-empty JSON document.",
        );
      }
      const jsonBytes = textEncoder.encode(jsonText);
      if (jsonBytes.byteLength > MAX_JSON_BYTES) {
        throw runnerErr(
          "invalid",
          `Request JSON length ${jsonBytes.byteLength} exceeds maximum ${MAX_JSON_BYTES}.`,
        );
      }

      const seen = new Set<string>();
      const prepared: Array<{ readonly shaBytes: Uint8Array; readonly bytes: Uint8Array }> = [];
      let totalBytes = 16 + jsonBytes.byteLength;

      for (const chunk of chunks) {
        if (!SHA256_HEX_RE.test(chunk.sha256)) {
          throw runnerErr("invalid", `Invalid chunk SHA-256 digest '${chunk.sha256}'.`);
        }
        const sha = chunk.sha256.toLowerCase();
        if (seen.has(sha))
          throw runnerErr("invalid", `Duplicate chunk SHA-256 '${sha}' in replay request.`);
        seen.add(sha);
        if (chunk.bytes.byteLength > MAX_SINGLE_CHUNK_BYTES) {
          throw runnerErr(
            "invalid",
            `Chunk '${sha}' length ${chunk.bytes.byteLength} exceeds maximum ${MAX_SINGLE_CHUNK_BYTES}.`,
          );
        }
        totalBytes += 72 + chunk.bytes.byteLength;
        if (totalBytes > MAX_TOTAL_PAYLOAD_BYTES) {
          throw runnerErr(
            "invalid",
            `Total replay payload (${totalBytes} bytes) exceeds maximum ${MAX_TOTAL_PAYLOAD_BYTES}.`,
          );
        }
        prepared.push({ shaBytes: textEncoder.encode(sha), bytes: chunk.bytes });
      }

      const frame = new Uint8Array(totalBytes);
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      let offset = 0;
      frame.set(FRAME_MAGIC, offset);
      view.setUint32(offset + 4, PROTOCOL_VERSION, true);
      view.setUint32(offset + 8, jsonBytes.byteLength, true);
      offset += 12;
      frame.set(jsonBytes, offset);
      offset += jsonBytes.byteLength;
      view.setUint32(offset, prepared.length, true);
      offset += 4;
      for (const entry of prepared) {
        view.setUint32(offset, entry.shaBytes.byteLength, true);
        frame.set(entry.shaBytes, offset + 4);
        offset += 4 + entry.shaBytes.byteLength;
        view.setUint32(offset, entry.bytes.byteLength, true);
        frame.set(entry.bytes, offset + 4);
        offset += 4 + entry.bytes.byteLength;
      }
      return frame;
    },
    catch: (error) =>
      error instanceof SpaceRunnerError
        ? error
        : runnerErr(
            "invalid",
            `Failed to encode Space replay frame: ${error instanceof Error ? error.message : String(error)}`,
          ),
  });
}

async function raceWithTimeout(
  promise: Promise<void>,
  ms: number,
  onTimeout?: () => void,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((r) => {
        timer = setTimeout(() => {
          onTimeout?.();
          r();
        }, ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function signalProcessGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fall through to direct child signal.
    }
  }
  try {
    child.kill(sig);
  } catch {
    // Already exited.
  }
}

async function terminateChildProcess(child: ChildProcess, exited: Promise<void>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    await exited;
    return;
  }
  if (child.pid && process.platform === "win32") {
    await execHostFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      timeout: KILL_DEADLINE_MS,
    }).catch(() => signalProcessGroup(child, "SIGKILL"));
  } else if (child.pid) {
    signalProcessGroup(child, "SIGTERM");
    await raceWithTimeout(exited, KILL_GRACE_MS, () => signalProcessGroup(child, "SIGKILL"));
  } else {
    signalProcessGroup(child, "SIGKILL");
  }
  await raceWithTimeout(exited, KILL_DEADLINE_MS);
}

function parseReplayResponseJson(stdout: string, stderr: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw runnerErr(
      "invalid",
      `Pe.Space.Runner stdout was not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { stderr: stderr || undefined },
    );
  }
  const obj = parsed as { schemaVersion?: unknown; status?: unknown } | null;
  if (
    typeof obj !== "object" ||
    obj === null ||
    Array.isArray(obj) ||
    obj.schemaVersion !== PROTOCOL_VERSION ||
    (obj.status !== "answered" && obj.status !== "gap")
  ) {
    throw runnerErr(
      "invalid",
      "Pe.Space.Runner returned a JSON payload that does not match SpaceReplayResponse v1.",
      {
        stderr: stderr || undefined,
      },
    );
  }
  return parsed;
}

type FrameOutcome =
  | { readonly ok: true; readonly json: string; readonly stderr: string }
  | { readonly ok: false; readonly error: SpaceRunnerError };

interface ServeProcess {
  readonly ownedHelperScratchDir: string | null;
  readonly isClosed: () => boolean;
  readonly sendRequest: (
    frame: Uint8Array,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => { readonly promise: Promise<FrameOutcome>; readonly cancel: () => Promise<void> };
  readonly closeGracefully: () => Promise<void>;
}

function spawnServeProcess(
  command: SpaceRunnerCommand,
  stagingRoot: string | undefined,
  ifcHelper: SpaceRunnerCommand | null,
  onSpawn?: (pid: number) => void,
): ServeProcess {
  const baseArgs = command.args ?? [];
  const ownedHelperScratchDir =
    stagingRoot && ifcHelper && !baseArgs.includes("--ifc-helper-scratch-dir")
      ? join(stagingRoot, ".ifc-helper", `runner-${randomUUID()}`)
      : null;
  const helperCliArgs =
    ifcHelper && !baseArgs.includes("--ifc-helper")
      ? [
          "--ifc-helper",
          ifcHelper.executable,
          ...(ifcHelper.args ?? []).flatMap((a) => ["--ifc-helper-arg", a]),
          ...(ownedHelperScratchDir ? ["--ifc-helper-scratch-dir", ownedHelperScratchDir] : []),
        ]
      : [];
  const args = [
    ...baseArgs,
    ...(baseArgs.includes("--serve") ? [] : ["--serve"]),
    ...(stagingRoot && !baseArgs.includes("--staging-root") ? ["--staging-root", stagingRoot] : []),
    ...helperCliArgs,
  ];

  let closed = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let stderrText = "";
  let buffer: Buffer = Buffer.alloc(0);
  let inflight: {
    readonly resolve: (outcome: FrameOutcome) => void;
    readonly cleanup: () => void;
    settled: boolean;
    terminating: { code: "timeout" | "cancelled"; message: string } | null;
  } | null = null;

  const child = spawnHostChild(
    "Pe.Space.Runner",
    command.executable,
    args,
    { windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] },
    (streamError) => {
      const code = (streamError as NodeJS.ErrnoException).code;
      if (code !== "EPIPE" && code !== "ERR_STREAM_DESTROYED") {
        stderrText = `${stderrText}\n${streamError.message}`.slice(-MAX_STDERR_BYTES);
      }
    },
  );
  if (child.pid !== undefined) onSpawn?.(child.pid);

  const settleInflight = (outcome: FrameOutcome) => {
    const active = inflight;
    if (!active || active.settled) return;
    active.settled = true;
    inflight = null;
    active.cleanup();
    active.resolve(outcome);
  };

  const failProtocol = (message: string) => {
    const stderr = stderrText.trim() || undefined;
    void terminateChildProcess(child, exited);
    settleInflight({ ok: false, error: runnerErr("invalid", message, { stderr }) });
  };

  const tryDrainFrame = () => {
    if (!inflight || inflight.settled || inflight.terminating || buffer.byteLength < 12) return;
    if (
      buffer[0] !== FRAME_MAGIC[0] ||
      buffer[1] !== FRAME_MAGIC[1] ||
      buffer[2] !== FRAME_MAGIC[2] ||
      buffer[3] !== FRAME_MAGIC[3]
    ) {
      failProtocol("Pe.Space.Runner --serve stdout had invalid PESR frame magic.");
      return;
    }
    const version = buffer.readUInt32LE(4);
    if (version !== PROTOCOL_VERSION) {
      failProtocol(
        `Pe.Space.Runner --serve stdout returned unsupported protocol version ${version}.`,
      );
      return;
    }
    const jsonLen = buffer.readUInt32LE(8);
    if (jsonLen === 0 || jsonLen > MAX_JSON_BYTES) {
      failProtocol(`Pe.Space.Runner --serve response JSON length ${jsonLen} is out of bounds.`);
      return;
    }
    const frameLen = 12 + jsonLen + 4;
    if (buffer.byteLength < frameLen) return;
    const chunkCount = buffer.readUInt32LE(12 + jsonLen);
    if (chunkCount !== 0) {
      failProtocol(`Pe.Space.Runner --serve response expected 0 chunks, got ${chunkCount}.`);
      return;
    }
    const json = buffer.subarray(12, 12 + jsonLen).toString("utf8");
    buffer = buffer.subarray(frameLen);
    const stderr = stderrText.trim();
    stderrText = "";
    settleInflight({ ok: true, json, stderr });
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    if (buffer.byteLength + chunk.byteLength > MAX_JSON_BYTES + 16) {
      failProtocol(`Pe.Space.Runner stdout exceeded maximum ${MAX_JSON_BYTES} bytes.`);
      return;
    }
    buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);
    tryDrainFrame();
  });

  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderrText = (stderrText + chunk).slice(-MAX_STDERR_BYTES);
  });

  const exited = new Promise<void>((resolveExit) => {
    child.once("close", (code, sig) => {
      closed = true;
      exitCode = code;
      exitSignal = sig;
      const stderr = stderrText.trim() || undefined;
      if (inflight?.terminating) {
        const { code: termCode, message } = inflight.terminating;
        settleInflight({ ok: false, error: runnerErr(termCode, message, { stderr }) });
      } else {
        const runnerCode = code === 2 || code === 3 || code === 4 ? "invalid" : "failed";
        const message =
          code !== null
            ? `Pe.Space.Runner exited with code ${code}.`
            : `Pe.Space.Runner terminated by signal ${sig ?? "unknown"}.`;
        settleInflight({
          ok: false,
          error: runnerErr(runnerCode, message, { stderr, exitCode: code ?? undefined }),
        });
      }
      resolveExit();
    });
    child.once("error", (spawnError) => {
      if (child.pid === undefined) {
        closed = true;
        resolveExit();
      }
      settleInflight({
        ok: false,
        error: runnerErr("failed", `Failed to spawn Pe.Space.Runner: ${spawnError.message}`, {
          stderr: stderrText.trim() || undefined,
        }),
      });
    });
  });

  return {
    ownedHelperScratchDir,
    isClosed: () => closed,
    sendRequest(frame, timeoutMs, signal) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      };
      const abortWith = (code: "timeout" | "cancelled", message: string) => {
        if (inflight && !inflight.terminating) inflight.terminating = { code, message };
        void terminateChildProcess(child, exited).then(() =>
          settleInflight({
            ok: false,
            error: runnerErr(code, message, { stderr: stderrText.trim() || undefined }),
          }),
        );
      };

      const promise = new Promise<FrameOutcome>((resolveOutcome) => {
        if (closed) {
          resolveOutcome({
            ok: false,
            error: runnerErr(
              "failed",
              `Pe.Space.Runner exited before request (code=${exitCode ?? "null"}, signal=${exitSignal ?? "none"}).`,
              { stderr: stderrText.trim() || undefined, exitCode: exitCode ?? undefined },
            ),
          });
          return;
        }
        inflight = { resolve: resolveOutcome, cleanup, settled: false, terminating: null };
        onAbort = () => abortWith("cancelled", "Space replay was cancelled by caller signal.");
        timer = setTimeout(
          () =>
            abortWith(
              "timeout",
              `Pe.Space.Runner timed out after ${timeoutMs} ms and was terminated.`,
            ),
          timeoutMs,
        );
        timer.unref();

        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        if (!child.stdin || child.stdin.destroyed) {
          void terminateChildProcess(child, exited).then(() =>
            settleInflight({
              ok: false,
              error: runnerErr("failed", "Pe.Space.Runner stdin is closed.", {
                stderr: stderrText.trim() || undefined,
              }),
            }),
          );
          return;
        }
        child.stdin.write(frame);
      });

      return {
        promise,
        cancel: async () => {
          cleanup();
          await terminateChildProcess(child, exited);
          settleInflight({
            ok: false,
            error: runnerErr("cancelled", "Space replay was interrupted.", {
              stderr: stderrText.trim() || undefined,
            }),
          });
        },
      };
    },
    async closeGracefully() {
      if (closed) {
        await exited;
        return;
      }
      try {
        child.stdin?.end();
      } catch {
        // Ignore broken pipe during shutdown.
      }
      await raceWithTimeout(exited, KILL_GRACE_MS);
      if (!closed) await terminateChildProcess(child, exited);
    },
  };
}

function createPersistentSpaceRunnerWorker(options: DesktopSpaceRunnerOptions) {
  let active: ServeProcess | null = null;
  let consecutiveCrashes = 0;
  let queue: Promise<void> = Promise.resolve();
  let closed = false;
  const maxCrashes = options.maxConsecutiveCrashes ?? MAX_CONSECUTIVE_CRASHES;
  const stagingRoot =
    options.stagingRoot ??
    (options.config?.rootPath
      ? join(options.config.rootPath, "cache", "space-staging")
      : undefined);

  const replay = (request: SpaceRunnerRequest): Effect.Effect<unknown, SpaceRunnerError> =>
    Effect.gen(function* () {
      const timeoutMs = request.timeoutMs ?? options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return yield* runnerErr(
          "invalid",
          `Space runner timeout must be a positive finite number, got ${timeoutMs}.`,
        );
      }
      if (request.signal?.aborted) {
        return yield* runnerErr(
          "cancelled",
          "Space replay request was aborted before spawning Pe.Space.Runner.",
        );
      }
      if (closed) {
        return yield* runnerErr("unavailable", "Desktop SpaceRunner layer has been shut down.");
      }

      const command = yield* resolveSpaceRunnerExecutable(options);
      const ifcHelper = resolveIfcHelperCommand(options);
      const frame = yield* encodeSpaceReplayFrame(request.request, request.chunks);

      const outcome = yield* Effect.callback<FrameOutcome>((resume) => {
        let cancelCurrent: (() => Promise<void>) | null = null;
        let interrupted = false;

        const run = async (): Promise<void> => {
          if (interrupted || closed) return;
          if (request.signal?.aborted) {
            resume(
              Effect.succeed({
                ok: false,
                error: runnerErr("cancelled", "Space replay was cancelled before dispatch."),
              }),
            );
            return;
          }

          for (let attempt = 0; attempt < 2; attempt++) {
            if (active?.isClosed()) {
              active = null;
              consecutiveCrashes++;
            }
            const reusedIdle = active !== null;
            if (!active) {
              if (consecutiveCrashes >= maxCrashes) {
                resume(
                  Effect.succeed({
                    ok: false,
                    error: runnerErr(
                      "failed",
                      `Pe.Space.Runner exceeded bounded restart limit (${maxCrashes} consecutive crashes).`,
                    ),
                  }),
                );
                return;
              }
              active = spawnServeProcess(command, stagingRoot, ifcHelper, options.onSpawn);
            }

            const proc = active;
            const call = proc.sendRequest(frame, timeoutMs, request.signal);
            cancelCurrent = async () => {
              if (active === proc) active = null;
              await call.cancel();
              cleanupOwnedHelperScratch(proc.ownedHelperScratchDir);
            };
            const result = await call.promise;
            if (interrupted) return;

            if (result.ok) {
              consecutiveCrashes = 0;
              resume(Effect.succeed(result));
              return;
            }
            if (active === proc) active = null;
            cleanupOwnedHelperScratch(proc.ownedHelperScratchDir);
            if (result.error.code === "failed" || result.error.code === "invalid") {
              consecutiveCrashes++;
            }
            const canRetryDeadIdle =
              attempt === 0 &&
              reusedIdle &&
              result.error.code === "failed" &&
              proc.isClosed() &&
              consecutiveCrashes < maxCrashes &&
              !request.signal?.aborted &&
              !closed;
            if (!canRetryDeadIdle) {
              resume(Effect.succeed(result));
              return;
            }
          }
        };

        queue = queue.then(run, run);
        return Effect.promise(async () => {
          interrupted = true;
          if (cancelCurrent) await cancelCurrent();
        });
      });

      if (!outcome.ok) return yield* outcome.error;
      return yield* Effect.try({
        try: () => parseReplayResponseJson(outcome.json, outcome.stderr),
        catch: (error) =>
          error instanceof SpaceRunnerError
            ? error
            : runnerErr("invalid", `Failed to parse Pe.Space.Runner response: ${String(error)}`),
      });
    });

  const shutdown = async (): Promise<void> => {
    closed = true;
    const proc = active;
    active = null;
    if (proc) {
      await proc.closeGracefully();
      cleanupOwnedHelperScratch(proc.ownedHelperScratchDir);
    }
  };

  return { replay, shutdown };
}

/** Remove ONLY this Runner instance's owned `.ifc-helper/runner-<uuid>` scratch directory once it has exited.
 *  Never touches sibling runs' scratch folders inside the shared `.ifc-helper` root. */
function cleanupOwnedHelperScratch(ownedScratchDir: string | null): void {
  if (!ownedScratchDir) return;
  try {
    rmSync(ownedScratchDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; host sweeps stale staging folders on next boot.
  }
}

/** Desktop `SpaceRunner` Layer backed by one persistent `Pe.Space.Runner --serve` child process with bounded crash recovery. */
export function desktopSpaceRunnerLayer(
  options: DesktopSpaceRunnerOptions,
): Layer.Layer<SpaceRunner> {
  return Layer.effect(
    SpaceRunner,
    Effect.gen(function* () {
      const worker = createPersistentSpaceRunnerWorker(options);
      yield* Effect.addFinalizer(() => Effect.promise(() => worker.shutdown()));
      return SpaceRunner.of({
        replay: Effect.fn("DesktopSpaceRunner.replay")(function* (
          request: SpaceRunnerRequest,
        ): Effect.fn.Return<unknown, SpaceRunnerError> {
          return yield* worker.replay(request);
        }),
      });
    }),
  );
}
