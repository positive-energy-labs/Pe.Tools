import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";

type ExecFileMock = (
  command: string,
  args: string[],
  options: unknown,
  done: (error: null, stdout: string, stderr: string) => void,
) => ChildProcess;

export function fakeExecChild(Child: typeof ChildProcess) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  return Object.assign(new Child(), {
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr, null, null] as const,
  });
}

/** Match Node's promisified execFile, including its synchronous child handle. */
export function promisifiableExecFile(execFile: ExecFileMock) {
  return Object.assign(execFile, {
    [promisify.custom](command: string, args: string[], options: unknown) {
      const { promise, resolve } = Promise.withResolvers<{ stdout: string; stderr: string }>();
      const child = execFile(command, args, options, (_error, stdout, stderr) =>
        resolve({ stdout, stderr }),
      );
      return Object.assign(promise, { child });
    },
  });
}
