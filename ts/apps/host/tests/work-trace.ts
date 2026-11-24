import { appendFileSync } from "node:fs";
import { setRuntimeTraceSink, type RuntimeTraceEvent } from "@pe/runtime/trace-port";

/**
 * PE_WORK_TRACE=<file> appends the work-move and work-retire events captured until the returned
 * stop runs, for tools/kernel-tla/models/TraceWorkCommitReplay.ts.
 */
export const captureWorkTrace = () => {
  const events: RuntimeTraceEvent[] = [];
  const stop = setRuntimeTraceSink((event) => events.push(event));
  return () => {
    stop();
    const file = process.env.PE_WORK_TRACE;
    // Each capture opens with a marker: windows and records are judged per capture.
    const lines = [{ kind: "capture" }, ...events].map((event) => JSON.stringify(event) + "\n");
    if (file) appendFileSync(file, lines.join(""));
  };
};
