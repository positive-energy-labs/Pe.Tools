import { execFileSync } from "node:child_process";
import { writeSync } from "node:fs";
import { relative, resolve } from "node:path";

const checkout = resolve(import.meta.dirname, "../..");

function dispatchRef() {
  const status = execFileSync(
    "git",
    [
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ],
    { cwd: checkout, encoding: "utf8" },
  )
    .trimEnd()
    .split("\n");
  const ref = status.find((line) => line.startsWith("# branch.oid "))?.split(" ")[2];
  if (!ref || ref === "(initial)")
    throw Error("Dispatch needs a Git commit. Commit the checkout first.");
  if (status.some((row) => !row.startsWith("# ")))
    throw Error("Uncommitted changes cannot travel. Commit your changes and run again.");
  return ref;
}

export function emitNeedsAndExit(
  capability: "windows" | "revit",
  resources: readonly string[],
  argv = [
    "node",
    relative(checkout, process.argv[1]!).replaceAll("\\", "/"),
    ...process.argv.slice(2),
  ],
): never {
  const request = { capability, ref: dispatchRef(), argv, resources };
  writeSync(1, `NEEDS ${JSON.stringify(request)}\n`);
  process.exit(5);
}
