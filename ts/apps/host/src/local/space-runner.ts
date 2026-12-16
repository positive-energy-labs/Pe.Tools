import { productInstallLayout } from "@pe/host-contracts/contracts";
import {
  SpaceRunner,
  SpaceRunnerError,
  type SpaceRunnerChunk,
  type SpaceRunnerRequest,
} from "@pe/host-core";
import { execHostFile, spawnHostChild, type ChildProcess } from "@pe/host-internal/host-child";
import { Effect, Layer } from "effect";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { DesktopHostConfigValue } from "../desktop-config.ts";

const FRAME_MAGIC = new Uint8Array([0x50, 0x45, 0x53, 0x52]); // "PESR"
const PROTOCOL_VERSION = 1;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_CHUNK_COUNT = 100_000;
const MAX_SINGLE_CHUNK_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_PAYLOAD_BYTES = 256 * 1024 * 1024;
const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 250;
const KILL_DEADLINE_MS = 5_000;

const textEncoder = new TextEncoder();

export interface SpaceRunnerCommand {
  readonly executable: string;
  readonly args?: ReadonlyArray<string>;
}

export interface DesktopSpaceRunnerOptions {
  /** Desktop host lane and roots for verified installed-root binary resolution. */
  readonly config?: Pick<DesktopHostConfigValue, "lane" | "installedRoot" | "sourceRoot">;
  /** Explicit runner command override for dev/test harnesses (never searched via PATH or cwd). */
  readonly command?: SpaceRunnerCommand;
  /** Default per-request execution timeout in milliseconds (bounded; defaults to 30_000). */
  readonly defaultTimeoutMs?: number;
  /** Optional hook invoked immediately after child spawn with the OS child PID (for observability/tests). */
  readonly onSpawn?: (pid: number) => void;
}

/**
 * Resolve the `Pe.Space.Runner` executable without EVER falling back to `cwd`, `PATH`, or an
 * unverified checkout.
 * - Explicit `command` (dev/test harnesses): requires an absolute path to an existing file.
 * - Installed lane: verifies `<installedRoot>/product.payloads.json` exists and resolves ONLY
 *   `<installedRoot>/<productInstallLayout["VersionedApp:space"]>` (`bin/space/Pe.Space.Runner.exe`).
 * - Dev lane without explicit `command`: checks only the checkout's own built runner under
 *   `<sourceRoot>/dotnet/Pe.Space.Runner/bin/...`.
 */
export function resolveSpaceRunnerExecutable(
  options: Pick<DesktopSpaceRunnerOptions, "config" | "command">,
): Effect.Effect<SpaceRunnerCommand, SpaceRunnerError> {
  return Effect.sync(() => {
    if (options.command) {
      const exe = options.command.executable;
      if (!exe || !isAbsolute(exe)) {
        return {
          ok: false as const,
          error: new SpaceRunnerError({
            code: "unavailable",
            message: `Space runner command must be an absolute path, got '${exe}'.`,
          }),
        };
      }
      if (!isExistingFile(exe)) {
        return {
          ok: false as const,
          error: new SpaceRunnerError({
            code: "unavailable",
            message: `Space runner executable not found at '${exe}'.`,
          }),
        };
      }
      return {
        ok: true as const,
        value: { executable: exe, args: options.command.args ?? [] } satisfies SpaceRunnerCommand,
      };
    }

    const config = options.config;
    if (!config) {
      return {
        ok: false as const,
        error: new SpaceRunnerError({
          code: "unavailable",
          message: "Desktop host configuration is required to locate Pe.Space.Runner.",
        }),
      };
    }

    if (config.lane === "installed") {
      if (!config.installedRoot || !isAbsolute(config.installedRoot)) {
        return {
          ok: false as const,
          error: new SpaceRunnerError({
            code: "unavailable",
            message: "Installed host has no verified installed root for Pe.Space.Runner.",
          }),
        };
      }
      const root = resolve(config.installedRoot);
      const manifestPath = join(root, "product.payloads.json");
      if (!isExistingFile(manifestPath)) {
        return {
          ok: false as const,
          error: new SpaceRunnerError({
            code: "unavailable",
            message: `Installed root '${root}' is missing product.payloads.json; refusing to search PATH or cwd.`,
          }),
        };
      }
      const installedExe = join(root, productInstallLayout["VersionedApp:space"]);
      if (!isExistingFile(installedExe)) {
        return {
          ok: false as const,
          error: new SpaceRunnerError({
            code: "unavailable",
            message: `Installed Pe.Space.Runner not found at '${installedExe}'.`,
          }),
        };
      }
      return { ok: true as const, value: { executable: installedExe, args: [] } };
    }

    if (config.sourceRoot && isAbsolute(config.sourceRoot)) {
      const binaryName = process.platform === "win32" ? "Pe.Space.Runner.exe" : "Pe.Space.Runner";
      const candidates = [
        join(
          config.sourceRoot,
          "dotnet",
          "Pe.Space.Runner",
          "bin",
          "Release",
          "net8.0",
          binaryName,
        ),
        join(config.sourceRoot, "dotnet", "Pe.Space.Runner", "bin", "Debug", "net8.0", binaryName),
      ];
      for (const candidate of candidates) {
        if (isExistingFile(candidate)) {
          return { ok: true as const, value: { executable: candidate, args: [] } };
        }
      }
    }

    return {
      ok: false as const,
      error: new SpaceRunnerError({
        code: "unavailable",
        message: "Built Pe.Space.Runner binary was not found in the configured checkout.",
      }),
    };
  }).pipe(
    Effect.flatMap((result) =>
      result.ok ? Effect.succeed(result.value) : Effect.fail(result.error),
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
        throw new SpaceRunnerError({
          code: "invalid",
          message: `Chunk count ${chunks.length} exceeds maximum ${MAX_CHUNK_COUNT}.`,
        });
      }

      const jsonText = JSON.stringify(request);
      if (typeof jsonText !== "string" || jsonText.length === 0) {
        throw new SpaceRunnerError({
          code: "invalid",
          message: "Space replay request must serialize to a non-empty JSON document.",
        });
      }
      const jsonBytes = textEncoder.encode(jsonText);
      if (jsonBytes.byteLength > MAX_JSON_BYTES) {
        throw new SpaceRunnerError({
          code: "invalid",
          message: `Request JSON length ${jsonBytes.byteLength} exceeds maximum ${MAX_JSON_BYTES}.`,
        });
      }

      const seen = new Set<string>();
      const prepared: Array<{ readonly shaBytes: Uint8Array; readonly bytes: Uint8Array }> = [];
      let totalBytes = 12 + jsonBytes.byteLength + 4;

      for (const chunk of chunks) {
        if (!SHA256_HEX_RE.test(chunk.sha256)) {
          throw new SpaceRunnerError({
            code: "invalid",
            message: `Invalid chunk SHA-256 digest '${chunk.sha256}'.`,
          });
        }
        const sha = chunk.sha256.toLowerCase();
        if (seen.has(sha)) {
          throw new SpaceRunnerError({
            code: "invalid",
            message: `Duplicate chunk SHA-256 '${sha}' in replay request.`,
          });
        }
        seen.add(sha);
        if (chunk.bytes.byteLength > MAX_SINGLE_CHUNK_BYTES) {
          throw new SpaceRunnerError({
            code: "invalid",
            message: `Chunk '${sha}' length ${chunk.bytes.byteLength} exceeds maximum ${MAX_SINGLE_CHUNK_BYTES}.`,
          });
        }
        totalBytes += 4 + 64 + 4 + chunk.bytes.byteLength;
        if (totalBytes > MAX_TOTAL_PAYLOAD_BYTES) {
          throw new SpaceRunnerError({
            code: "invalid",
            message: `Total replay payload (${totalBytes} bytes) exceeds maximum ${MAX_TOTAL_PAYLOAD_BYTES}.`,
          });
        }
        prepared.push({ shaBytes: textEncoder.encode(sha), bytes: chunk.bytes });
      }

      const frame = new Uint8Array(totalBytes);
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      let offset = 0;

      frame.set(FRAME_MAGIC, offset);
      offset += 4;
      view.setUint32(offset, PROTOCOL_VERSION, true);
      offset += 4;
      view.setUint32(offset, jsonBytes.byteLength, true);
      offset += 4;
      frame.set(jsonBytes, offset);
      offset += jsonBytes.byteLength;

      view.setUint32(offset, prepared.length, true);
      offset += 4;

      for (const entry of prepared) {
        view.setUint32(offset, entry.shaBytes.byteLength, true);
        offset += 4;
        frame.set(entry.shaBytes, offset);
        offset += entry.shaBytes.byteLength;
        view.setUint32(offset, entry.bytes.byteLength, true);
        offset += 4;
        frame.set(entry.bytes, offset);
        offset += entry.bytes.byteLength;
      }

      return frame;
    },
    catch: (error) =>
      error instanceof SpaceRunnerError
        ? error
        : new SpaceRunnerError({
            code: "invalid",
            message: `Failed to encode Space replay frame: ${error instanceof Error ? error.message : String(error)}`,
          }),
  });
}

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

async function terminateChildProcess(child: ChildProcess, exited: Promise<void>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    await exited;
    return;
  }
  const pid = child.pid;
  if (pid && process.platform === "win32") {
    await execHostFile("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: KILL_DEADLINE_MS,
    }).catch(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    });
  } else if (pid) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    }
    let escalate: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exited,
        new Promise<void>((resolveWait) => {
          escalate = setTimeout(() => {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              try {
                child.kill("SIGKILL");
              } catch {
                // Already exited.
              }
            }
            resolveWait();
          }, KILL_GRACE_MS);
          escalate.unref();
        }),
      ]);
    } finally {
      clearTimeout(escalate);
    }
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }

  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exited,
      new Promise<void>((resolveWait) => {
        deadline = setTimeout(resolveWait, KILL_DEADLINE_MS);
        deadline.unref();
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

function parseReplayResponse(
  stdout: string,
  stderr: string,
): Effect.Effect<unknown, SpaceRunnerError> {
  return Effect.try({
    try: () => {
      const parsed: unknown = JSON.parse(stdout);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        (parsed as { schemaVersion?: unknown }).schemaVersion !== PROTOCOL_VERSION ||
        ((parsed as { status?: unknown }).status !== "answered" &&
          (parsed as { status?: unknown }).status !== "gap")
      ) {
        throw new SpaceRunnerError({
          code: "invalid",
          message:
            "Pe.Space.Runner returned a JSON payload that does not match SpaceReplayResponse v1.",
          stderr: stderr || undefined,
        });
      }
      return parsed;
    },
    catch: (error) =>
      error instanceof SpaceRunnerError
        ? error
        : new SpaceRunnerError({
            code: "invalid",
            message: `Pe.Space.Runner stdout was not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
            stderr: stderr || undefined,
          }),
  });
}

function executeSpaceRunner(
  options: DesktopSpaceRunnerOptions,
  request: SpaceRunnerRequest,
): Effect.Effect<unknown, SpaceRunnerError> {
  return Effect.gen(function* () {
    const timeoutMs = request.timeoutMs ?? options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return yield* new SpaceRunnerError({
        code: "invalid",
        message: `Space runner timeout must be a positive finite number, got ${timeoutMs}.`,
      });
    }
    if (request.signal?.aborted) {
      return yield* new SpaceRunnerError({
        code: "cancelled",
        message: "Space replay request was aborted before spawning Pe.Space.Runner.",
      });
    }

    const command = yield* resolveSpaceRunnerExecutable(options);
    const frame = yield* encodeSpaceReplayFrame(request.request, request.chunks);

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const running = yield* Effect.acquireRelease(
          Effect.try({
            try: () => {
              let settled = false;
              let closed = false;
              let timedOut = false;
              let aborted = false;
              let stdoutBytes = 0;
              const stdoutChunks: Buffer[] = [];
              let stdoutOverflow = false;
              let stderrText = "";

              const child = spawnHostChild(
                "Pe.Space.Runner",
                command.executable,
                command.args ?? [],
                {
                  windowsHide: true,
                  detached: process.platform !== "win32",
                  stdio: ["pipe", "pipe", "pipe"],
                },
                (streamError) => {
                  // Expected EPIPE when child exits early on malformed input is handled via close/exitCode.
                  const code = (streamError as NodeJS.ErrnoException).code;
                  if (code !== "EPIPE" && code !== "ERR_STREAM_DESTROYED") {
                    stderrText = `${stderrText}\n${streamError.message}`.slice(-MAX_STDERR_BYTES);
                  }
                },
              );
              if (child.pid !== undefined) {
                options.onSpawn?.(child.pid);
              }

              child.stdout?.on("data", (chunk: Buffer) => {
                stdoutBytes += chunk.byteLength;
                if (stdoutBytes > MAX_STDOUT_BYTES) {
                  stdoutOverflow = true;
                  child.kill("SIGKILL");
                  return;
                }
                stdoutChunks.push(chunk);
              });
              child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
                stderrText = (stderrText + chunk).slice(-MAX_STDERR_BYTES);
              });

              const exited = new Promise<void>((resolveExit) => {
                child.once("close", () => {
                  closed = true;
                  resolveExit();
                });
                child.once("error", () => {
                  if (child.pid === undefined) {
                    closed = true;
                    resolveExit();
                  }
                });
              });

              const outcome = new Promise<
                | { readonly ok: true; readonly stdout: string; readonly stderr: string }
                | { readonly ok: false; readonly error: SpaceRunnerError }
              >((resolveOutcome) => {
                const finish = (
                  value:
                    | { readonly ok: true; readonly stdout: string; readonly stderr: string }
                    | { readonly ok: false; readonly error: SpaceRunnerError },
                ) => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  request.signal?.removeEventListener("abort", onAbort);
                  resolveOutcome(value);
                };

                const onAbort = () => {
                  aborted = true;
                  void terminateChildProcess(child, exited).then(() =>
                    finish({
                      ok: false,
                      error: new SpaceRunnerError({
                        code: "cancelled",
                        message: "Space replay was cancelled by caller signal.",
                        stderr: stderrText.trim() || undefined,
                      }),
                    }),
                  );
                };

                const timer = setTimeout(() => {
                  timedOut = true;
                  void terminateChildProcess(child, exited).then(() =>
                    finish({
                      ok: false,
                      error: new SpaceRunnerError({
                        code: "timeout",
                        message: `Pe.Space.Runner timed out after ${timeoutMs} ms and was terminated.`,
                        stderr: stderrText.trim() || undefined,
                      }),
                    }),
                  );
                }, timeoutMs);
                timer.unref();

                if (request.signal) {
                  if (request.signal.aborted) {
                    onAbort();
                  } else {
                    request.signal.addEventListener("abort", onAbort, { once: true });
                  }
                }

                child.once("error", (spawnError) => {
                  finish({
                    ok: false,
                    error: new SpaceRunnerError({
                      code: "failed",
                      message: `Failed to spawn Pe.Space.Runner: ${spawnError.message}`,
                      stderr: stderrText.trim() || undefined,
                    }),
                  });
                });

                child.once("close", (exitCode, signal) => {
                  const trimmedStderr = stderrText.trim();
                  if (aborted) {
                    finish({
                      ok: false,
                      error: new SpaceRunnerError({
                        code: "cancelled",
                        message: "Space replay was cancelled by caller signal.",
                        stderr: trimmedStderr || undefined,
                      }),
                    });
                    return;
                  }
                  if (timedOut) {
                    finish({
                      ok: false,
                      error: new SpaceRunnerError({
                        code: "timeout",
                        message: `Pe.Space.Runner timed out after ${timeoutMs} ms and was terminated.`,
                        stderr: trimmedStderr || undefined,
                      }),
                    });
                    return;
                  }
                  if (stdoutOverflow) {
                    finish({
                      ok: false,
                      error: new SpaceRunnerError({
                        code: "invalid",
                        message: `Pe.Space.Runner stdout exceeded maximum ${MAX_STDOUT_BYTES} bytes.`,
                        stderr: trimmedStderr || undefined,
                      }),
                    });
                    return;
                  }
                  if (exitCode !== 0) {
                    const code =
                      exitCode === 2 || exitCode === 3 || exitCode === 4 ? "invalid" : "failed";
                    finish({
                      ok: false,
                      error: new SpaceRunnerError({
                        code,
                        message:
                          exitCode !== null
                            ? `Pe.Space.Runner exited with code ${exitCode}.`
                            : `Pe.Space.Runner terminated by signal ${signal ?? "unknown"}.`,
                        stderr: trimmedStderr || undefined,
                        exitCode: exitCode ?? undefined,
                      }),
                    });
                    return;
                  }
                  finish({
                    ok: true,
                    stdout: Buffer.concat(stdoutChunks).toString("utf8"),
                    stderr: trimmedStderr,
                  });
                });
              });

              // Write binary frame and close stdin so runner sees clean EOF.
              child.stdin?.end(frame);

              return {
                child,
                exited,
                outcome,
                cancel: () => {
                  aborted = true;
                },
                isClosed: () => closed,
              };
            },
            catch: (error) =>
              new SpaceRunnerError({
                code: "failed",
                message: `Failed to start Pe.Space.Runner: ${error instanceof Error ? error.message : String(error)}`,
              }),
          }),
          (state) =>
            // Release finalizer guarantees zero orphan processes on Effect interruption, timeout, or failure.
            Effect.promise(() =>
              state.isClosed() ? state.exited : terminateChildProcess(state.child, state.exited),
            ),
        );

        const result = yield* Effect.callback<
          | { readonly ok: true; readonly stdout: string; readonly stderr: string }
          | { readonly ok: false; readonly error: SpaceRunnerError }
        >((resume) => {
          void running.outcome.then((value) => resume(Effect.succeed(value)));
          return Effect.promise(() => {
            running.cancel();
            return running.isClosed()
              ? running.exited
              : terminateChildProcess(running.child, running.exited);
          });
        });
        if (!result.ok) {
          return yield* result.error;
        }
        return yield* parseReplayResponse(result.stdout, result.stderr);
      }),
    );
  });
}

/** Desktop `SpaceRunner` Layer spawning one bounded `Pe.Space.Runner` process per offline replay request. */
export function desktopSpaceRunnerLayer(
  options: DesktopSpaceRunnerOptions,
): Layer.Layer<SpaceRunner> {
  return Layer.succeed(
    SpaceRunner,
    SpaceRunner.of({
      replay: Effect.fn("DesktopSpaceRunner.replay")(function* (
        request: SpaceRunnerRequest,
      ): Effect.fn.Return<unknown, SpaceRunnerError> {
        return yield* executeSpaceRunner(options, request);
      }),
    }),
  );
}
