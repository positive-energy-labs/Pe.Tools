/**
 * The ops-catalog build. The native operation catalog projections are build output in ignored
 * `generated/` (op types, host catalog, native homes, command codes), never checked in;
 * Pe.Dev.Catalog (the C# op registry) stays the only contract authority.
 *
 *   node scripts/ops-catalog-hash.ts           rebuild what is stale; a no-op when current
 *   node scripts/ops-catalog-hash.ts --force   re-export from C# even when the source digest matches
 *
 * One stamp, `.cache/ops-catalog.stamp.json`, keeps a warm run in the tens of milliseconds:
 * - `source` digests every nonignored dotnet C# source outside tests; a change re-runs the dotnet
 *   exporter (about a minute warm), which rewrites `.cache/ops-catalog.json`;
 * - `projection` digests that catalog plus host-typegen and its inputs (the host answer positions,
 *   the trial spelling); a change re-runs host-typegen (seconds).
 *
 * The checked-in command table (`host-contracts/src/agent/generated/command-axes.generated.ts`) derives
 * from these projections and product actions; `ts/scripts/refresh-command-table.ts` owns its
 * check, run by the gate right after this build.
 *
 * Every package build that resolves these projections runs this script first, so a fresh clone
 * builds without a prior setup. Runs do not serialize: start parallel cold builds after one run
 * (setup, the gate, or CI's own catalog step), or two exports race on Pe.App's build output.
 *
 * A `*.generated.cs` is a TypeScript projection into C# (`PeRoutes.generated.cs`, written by
 * `codegen:routes`), never an op source, so it stays outside the digest: adding a route must not
 * re-run the exporter. `route-codegen-hash-scope.guard.test.ts` holds that boundary.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const PACKAGE = resolve(import.meta.dirname, "..");
const ROOT = resolve(PACKAGE, "../../..");
const CATALOG = resolve(PACKAGE, ".cache/ops-catalog.json");
const STAMP = resolve(PACKAGE, ".cache/ops-catalog.stamp.json");
const GENERATOR = resolve(import.meta.dirname, "host-typegen.ts");
// The host's answer positions and the trial spelling shape one projection, the host answers.
const GENERATOR_INPUTS = [
  GENERATOR,
  resolve(import.meta.dirname, "host-answers.ts"),
  resolve(import.meta.dirname, "answer-positions.ts"),
  resolve(PACKAGE, "src/agent/trial-identity.ts"),
];
const outputs = ["host-ops", "host-catalog", "native-homes", "native-commands", "host-answers"].map(
  (name) => resolve(PACKAGE, `generated/${name}.generated.ts`),
);
const stampSchema = z.object({ source: z.string(), projection: z.string() });

/** The hashed C# sources, repo-relative with forward slashes, sorted. */
export function hashedSources(): string[] {
  return [
    ...new Set(
      execFileSync(
        "git",
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "dotnet"],
        { cwd: ROOT },
      )
        .toString("utf8")
        .split("\0")
        .filter(
          (f) =>
            f.endsWith(".cs") &&
            !f.endsWith(".generated.cs") &&
            !/\.Tests\//.test(f) &&
            existsSync(resolve(ROOT, f)),
        ),
    ),
  ].sort();
}

/** Git blob hashes apply the same eol normalization in every checkout. */
function sourceDigest(): string {
  const sources = hashedSources();
  const blobs = execFileSync("git", ["hash-object", "--stdin-paths"], {
    cwd: ROOT,
    input: `${sources.join("\n")}\n`,
  })
    .toString("utf8")
    .trim()
    .split("\n");
  const hash = createHash("sha256");
  sources.forEach((f, i) => hash.update(f).update(blobs[i] ?? ""));
  return hash.digest("hex");
}

function projectionDigest(): string {
  const hash = createHash("sha256");
  for (const file of [CATALOG, ...GENERATOR_INPUTS])
    hash.update(readFileSync(file, "utf8").replaceAll("\r\n", "\n"));
  return hash.digest("hex");
}

function run(label: string, command: string, args: string[]) {
  console.log(`ops-catalog: ${label}`);
  const done = spawnSync(command, args, {
    cwd: PACKAGE,
    stdio: "inherit",
    shell: process.platform === "win32" && command !== process.execPath,
  });
  if (done.error) throw done.error;
  if (done.status !== 0) {
    console.error(`ops-catalog: ${label} failed (exit ${done.status ?? "signal"})`);
    process.exit(done.status ?? 1);
  }
}

if (import.meta.main) {
  const stamp = existsSync(STAMP)
    ? stampSchema.safeParse(JSON.parse(readFileSync(STAMP, "utf8"))).data
    : undefined;
  const source = sourceDigest();
  if (process.argv.includes("--force") || !existsSync(CATALOG) || stamp?.source !== source)
    run("export the C# op catalog", "pnpm", ["run", "codegen:export"]);
  const projection = projectionDigest();
  if (stamp?.projection !== projection || !outputs.every((file) => existsSync(file)))
    run("project the catalog into TypeScript", process.execPath, [GENERATOR, "--catalog", CATALOG]);
  if (stamp?.source !== source || stamp.projection !== projection)
    writeFileSync(STAMP, `${JSON.stringify({ source, projection })}\n`);
  console.log("ops-catalog: native operation projections are current");
}
