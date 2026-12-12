import { randomUUID } from "node:crypto";
import { appendStateLine } from "@pe/host-contracts/node/kinds";
import { renameSync, rmSync, statSync } from "node:fs";
import { extname } from "node:path";

const segmentBytes = 5 * 1024 * 1024;
const segments = 4;
function segmentPath(file: string, index: number) {
  if (!index) return file;
  const extension = extname(file);
  return file.slice(0, file.length - extension.length) + "." + index + extension;
}

export const consoleLogSegments = (file: string) =>
  Array.from({ length: segments }, (_, index) => segmentPath(file, index));

/** Append to the installed console output under logs/, with three previous segments. */
export function appendConsoleLog(file: string, record: string): void {
  const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (size && size + Buffer.byteLength(record) > segmentBytes) {
    // A held archive can prevent rotation. Keep the incoming record in the current file.
    try {
      rotate(file);
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error;
    }
  }
  appendStateLine(file, record.endsWith("\n") ? record.slice(0, -1) : record);
}

function rotate(file: string) {
  const moved: [from: string, to: string][] = [];
  const move = (from: string, to: string) => {
    try {
      renameSync(from, to);
      moved.push([from, to]);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  };
  // Hold the oldest until the rollover succeeds, so an archive lock cannot evict it early.
  const retired = segmentPath(file, segments - 1) + "." + randomUUID() + ".txt";
  try {
    move(segmentPath(file, segments - 1), retired);
    for (let index = segments - 1; index > 0; index--)
      move(segmentPath(file, index - 1), segmentPath(file, index));
  } catch (error) {
    for (const [from, to] of moved.reverse()) renameSync(to, from);
    throw error;
  }
  rmSync(retired, { force: true });
}
