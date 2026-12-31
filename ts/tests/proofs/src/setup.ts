import { checkClient, preparedFor, prepareProofs } from "./prepare.ts";

export default function setup() {
  const [mode, ...words] = process.argv.slice(2);
  if (mode === "list") return;
  checkClient();
  if (process.platform !== "win32") return;
  if (process.env.JOB_REVIT_SEAT === "none")
    throw Error(
      "JOB_REVIT_SEAT is none: this job may not start Revit. Queue it with a Revit seat.",
    );
  if (process.env.PE_INSTALLED_HOLD === "1" && words.includes("hold.proof.ts")) return;
  if (
    mode === "run" &&
    process.env.JOB_REVIT_SEAT &&
    preparedFor(words, process.env.JOB_PREPARED_ARGV)
  )
    return;
  prepareProofs();
}
