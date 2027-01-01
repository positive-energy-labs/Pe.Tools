import { performance } from "node:perf_hooks";
import { checkClient, preparedFor, prepareProofs, readPrepareTiming } from "./prepare.ts";

const roundSeconds = (ms: number) => Math.round(ms / 10) / 100;

export default function setup() {
  const [mode, ...words] = process.argv.slice(2);
  if (mode === "list") return;
  checkClient();
  if (process.platform !== "win32") return;
  if (process.env.JOB_REVIT_SEAT === "none")
    throw Error(
      "JOB_REVIT_SEAT is none: this job may not start Revit. Queue it with a Revit seat.",
    );
  if (process.env.PE_INSTALLED_HOLD === "1" && words.includes("hold.proof.ts")) {
    process.env.PE_PROOF_PREPARE_SECONDS = "0";
    return;
  }
  if (
    mode === "run" &&
    process.env.JOB_REVIT_SEAT &&
    preparedFor(words, process.env.JOB_PREPARED_ARGV)
  ) {
    const prepared = readPrepareTiming(words);
    if (prepared !== undefined) process.env.PE_PROOF_PREPARE_SECONDS = String(prepared);
    return;
  }
  const started = performance.now();
  prepareProofs();
  process.env.PE_PROOF_PREPARE_SECONDS = String(roundSeconds(performance.now() - started));
}
