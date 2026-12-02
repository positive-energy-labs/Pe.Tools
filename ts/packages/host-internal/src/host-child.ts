import {
  execFile,
  execFileSync,
  spawn,
  type ExecFileOptions,
  type SpawnOptions,
} from "node:child_process";
import { promisify } from "node:util";
import { Effect } from "effect";
import { logChildStreamErrors } from "@pe/runtime/node-child-streams";
export { logChildStreamErrors };
export type { ChildProcess } from "node:child_process";
export const execHostFileSync = execFileSync;

export function spawnHostChild(
  role: string,
  command: string,
  args: readonly string[],
  options: SpawnOptions,
  onStreamError?: (error: Error) => void,
) {
  return logChildStreamErrors(role, spawn(command, args, options), onStreamError);
}

const execFilePromise = promisify(execFile);
export function execHostFile(
  command: string,
  args: readonly string[],
  options: Omit<ExecFileOptions, "encoding">,
) {
  const running = execFilePromise(command, [...args], { ...options, encoding: "utf8" });
  logChildStreamErrors(command, running.child);
  return running;
}

/** Native options reach Node unchanged; Effect's process adapter drops windowsHide. */
export function runHostChild(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    windowsHide?: boolean;
    all?: boolean;
    input?: string;
  } = {},
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const running = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            const child = spawn(command, [...args], {
              cwd: options.cwd,
              env: options.env,
              windowsHide: options.windowsHide ?? true,
              detached: process.platform !== "win32",
              stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
            });
            let closed = false;
            let stdout = "";
            let output = "";
            let stderr = "";
            child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
              stdout += chunk;
              if (options.all) output += chunk;
            });
            child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
              if (options.all) output += chunk;
              stderr = (stderr + chunk).slice(-4096);
            });
            const exited = new Promise<void>((resolve) =>
              child.once("close", () => {
                closed = true;
                resolve();
              }),
            );
            const result = new Promise<{
              stdout: string;
              output: string;
              stderr: string;
              exitCode: number | null;
            }>((resolve, reject) => {
              child.once("error", reject);
              logChildStreamErrors(command, child, reject);
              child.once("close", (exitCode) =>
                resolve({ stdout, output: options.all ? output : stdout, stderr, exitCode }),
              );
            });
            child.stdin?.end(options.input);
            return { child, exited, needsCleanup: () => !closed, result };
          },
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
        (running) =>
          Effect.promise(async () => {
            if (!running.needsCleanup()) return;
            const { child } = running;
            if (child.pid && process.platform === "win32")
              await execHostFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
                windowsHide: true,
                timeout: 5000,
              }).catch(() => child.kill());
            else if (child.pid) {
              try {
                process.kill(-child.pid, "SIGTERM");
              } catch {
                child.kill();
              }
            }
            let deadline: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                running.exited,
                new Promise<never>((_resolve, reject) => {
                  deadline = setTimeout(
                    () => reject(Error("The host child did not close after termination.")),
                    5000,
                  );
                }),
              ]);
            } finally {
              clearTimeout(deadline);
            }
          }),
      );
      return yield* Effect.tryPromise({
        try: () => running.result,
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      });
    }),
  );
}
