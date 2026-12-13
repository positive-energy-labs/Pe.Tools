import {
  diagnosticLineWriter,
  redactDiagnosticLines,
} from "@pe/host-contracts/agent/diagnostic-redaction";

import { productPathNames } from "@pe/host-contracts/contracts";
import { appendStateLine } from "@pe/host-contracts/node/kinds";
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, statSync } from "node:fs";
import { extname, join } from "node:path";

/** The file and the terminal receive the same projected text. */
function diagnosticStdioCapture(append: (line: string) => void) {
  let forwarded = "";
  const writer = diagnosticLineWriter((line) => {
    forwarded += line;
    append(line);
  });
  const take = () => {
    const output = forwarded;
    forwarded = "";
    return output;
  };
  return {
    push(text: string) {
      writer.push(text);
      return take();
    },
    flush() {
      writer.flush();
      return take();
    },
  };
}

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
function appendConsoleLog(file: string, record: string): void {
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

/** Capture T3 and Pe output from registration onward. The desktop bootstrap owns stdin. */
export function captureInstalledConsole(root: string) {
  const file = join(root, productPathNames.logsDirectoryName, productPathNames.hostLogFileName);
  const releases = [process.stdout, process.stderr].map((stream) => {
    const original = stream.write;
    const write = original.bind(stream);
    const capture = diagnosticStdioCapture((line) => {
      try {
        appendConsoleLog(file, `${new Date().toISOString()} ${line}`);
      } catch (error) {
        write(`Host log append failed: ${redactDiagnosticLines(String(error))}\n`);
      }
    });
    stream.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      // eslint-disable-next-line no-control-regex -- console color escapes are not log data
      return write(capture.push(text.replace(/\x1b\[[0-9;]*m/g, "")), ...rest);
    }) as typeof stream.write;
    const release = () => {
      stream.write = original;
      write(capture.flush());
      process.off("exit", release);
    };
    process.once("exit", release);
    return release;
  });
  return () => releases.forEach((release) => release());
}
