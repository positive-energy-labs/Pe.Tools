import { checkClient, prepareProofs } from "./prepare.ts";

export default function setup() {
  const [mode, ...words] = process.argv.slice(2);
  if (mode === "list") return;
  if (process.platform !== "win32") {
    checkClient();
    return;
  }
  if (process.env.JOB_REVIT_SEAT === "none")
    throw Error(
      "JOB_REVIT_SEAT is none: this job may not start Revit. Queue it with a Revit seat.",
    );
  prepareProofs(words);
}
