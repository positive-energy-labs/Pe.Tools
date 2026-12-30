import { spawnSync } from "node:child_process";
import { relative, resolve } from "node:path";

const CHECKOUT = resolve(import.meta.dirname, "../..");

function gitRevParseHead(cwd: string): string {
  const res = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git rev-parse HEAD failed (${res.status}): ${res.stderr}`);
  return (res.stdout ?? "").replace(/[\r\n]+$/, "");
}

export function emitNeedsAndExit(
  capability: string,
  scriptPath = process.argv[1] || "",
  extraArgs = process.argv.slice(2),
): never {
  const payload = {
    capability,
    ref: gitRevParseHead(CHECKOUT),
    argv: ["node", relative(CHECKOUT, resolve(scriptPath)).replaceAll("\\", "/"), ...extraArgs],
  };
  process.stdout.write(`NEEDS ${JSON.stringify(payload)}\n`);
  process.exit(5);
}
