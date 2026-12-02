import {
  appendFileSync,
  closeSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
  const previousSize = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  const size = previousSize > segmentBytes ? trimPreviousLog(file, previousSize) : previousSize;
  let remaining = Buffer.from(record);
  if (size && size + remaining.length > segmentBytes) rotate(file);
  // Console messages normally fit in one segment. Even an oversized write must obey retention.
  while (remaining.length > segmentBytes) {
    appendFileSync(file, remaining.subarray(0, segmentBytes));
    rotate(file);
    remaining = remaining.subarray(segmentBytes);
  }
  appendFileSync(file, remaining);
}

function rotate(file: string) {
  for (let index = segments - 1; index > 0; index--) {
    const previous = segmentPath(file, index - 1);
    try {
      renameSync(previous, segmentPath(file, index));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
}

/** The first boot after an upgrade can inherit a log larger than the entire retention budget. */
function trimPreviousLog(file: string, size: number) {
  const tail = Buffer.allocUnsafe(segmentBytes + 1);
  const fd = openSync(file, "r");
  let read: number;
  try {
    read = readSync(fd, tail, 0, tail.length, size - tail.length);
  } finally {
    closeSync(fd);
  }
  const bytes = tail.subarray(1, read);
  const line = tail[0] === 0x0a ? -1 : bytes.indexOf(0x0a);
  const retained = bytes.subarray(line + 1);
  writeFileSync(file, retained);
  return retained.length;
}
