import { execFileSync } from "node:child_process";
import { writeSync } from "node:fs";
import { checkout, prepareProofs } from "./prepare.ts";

export const needsLine = (argv: readonly string[], ref: string) =>
  `NEEDS ${JSON.stringify({
    capability: "revit",
    ref,
    argv: ["pnpm", "--dir", "ts/tests/proofs", "exec", "vp", "test", "run", ...argv],
  })}\n`;

export default function setup() {
  const [mode, ...words] = process.argv.slice(2);
  if (mode === "list") return;
  if (process.platform !== "win32") {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
    if (git("status", "--porcelain"))
      console.error("This proof runs from a commit. Your uncommitted changes are not in it.");
    writeSync(1, needsLine(words, git("rev-parse", "HEAD")));
    process.exit(5);
  }
  if (process.env.JOB_REVIT_SEAT === "none")
    throw Error(
      "JOB_REVIT_SEAT is none: this job may not start Revit. Queue it with a Revit seat.",
    );
  prepareProofs(words);
}
