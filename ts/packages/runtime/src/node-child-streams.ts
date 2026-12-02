import type { ChildProcess } from "node:child_process";

export function logChildStreamErrors<T extends ChildProcess>(
  role: string,
  child: T,
  onError?: (error: Error) => void,
): T {
  child.stdio.forEach((stream, fd) => {
    stream?.on("error", (error: Error) => {
      console.warn("Child process stream failed", { child: role, fd, error: error.message });
      onError?.(error);
    });
  });
  return child;
}
