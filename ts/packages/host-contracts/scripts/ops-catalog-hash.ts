import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { takeLane } from "../../../scripts/lane.ts";
import { sharedCache } from "../../../scripts/shared-cache.ts";

const PACKAGE = resolve(import.meta.dirname, "..");
const ROOT = resolve(PACKAGE, "../../..");
const CATALOG = resolve(PACKAGE, ".cache/ops-catalog.json");
const STAMP = resolve(PACKAGE, ".cache/ops-catalog.stamp.json");
const SHARED = sharedCache("ops-catalog");
const EXPORTER = resolve(ROOT, "dotnet/Pe.Dev.Catalog");
const GENERATOR = resolve(import.meta.dirname, "host-typegen.ts");
const outputs = ["host-ops", "host-catalog", "native-homes", "native-commands"].map((name) =>
  resolve(PACKAGE, `generated/${name}.generated.ts`),
);
const stampSchema = z.object({ source: z.string(), projection: z.string() });

export function hashedSources(): string[] {
  return [
    ...new Set(
      execFileSync(
        "git",
        [
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
          "--",
          "dotnet",
          "Directory.Build.props",
          "global.json",
        ],
        { cwd: ROOT },
      )
        .toString("utf8")
        .split("\0")
        .filter(
          (f) =>
            /\.(?:cs|csproj|props|json)$/.test(f) &&
            !f.endsWith(".generated.cs") &&
            !/\.Tests\//.test(f) &&
            existsSync(resolve(ROOT, f)),
        ),
    ),
  ].sort();
}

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
  for (const file of [CATALOG, GENERATOR])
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
  mkdirSync(resolve(PACKAGE, ".cache"), { recursive: true });
  const source = sourceDigest();
  const force = process.argv.includes("--force");
  const shared = join(SHARED, `${source}.json`);
  // FOOTGUN: The lane comes before the checkout's lock. A lane holder in this checkout may be waiting for that lock.
  if (force || !existsSync(shared)) await takeLane("build");
  const lock = new DatabaseSync(resolve(PACKAGE, ".cache/ops-catalog.lock"));
  lock.exec("PRAGMA busy_timeout = 1800000; BEGIN EXCLUSIVE");
  const stamp = existsSync(STAMP)
    ? stampSchema.safeParse(JSON.parse(readFileSync(STAMP, "utf8"))).data
    : undefined;
  if (force || !existsSync(CATALOG) || stamp?.source !== source) {
    if (!force && existsSync(shared)) {
      console.log("ops-catalog: reuse the catalog another checkout exported from the same C#");
      copyFileSync(shared, CATALOG);
    } else {
      // Any Revit year exports the same catalog, so setup names the add-in build it needs next and compiles once.
      const exporter = ["dotnet", "run", "--disable-build-servers", "--project", EXPORTER];
      const [command, ...args] = process.argv.includes("--release")
        ? [...exporter, "-c", "Release.R2025", "-p:IsRepackable=false"]
        : [
            "python",
            resolve(ROOT, "tools/workstation.py"),
            "with-sdk-source",
            "--",
            ...exporter,
            ...(process.env.PE_ADDIN_BUILD?.split(" ") ?? ["-c", "Debug.R25"]),
          ];
      run("export the C# op catalog", command!, [...args, "--", "--out", CATALOG]);
      if (sourceDigest() === source) {
        mkdirSync(SHARED, { recursive: true });
        const partial = `${shared}.${process.pid}`;
        copyFileSync(CATALOG, partial);
        renameSync(partial, shared);
      }
    }
  }
  const projection = projectionDigest();
  if (stamp?.projection !== projection || !outputs.every((file) => existsSync(file)))
    run("project the catalog into TypeScript", process.execPath, [GENERATOR, "--catalog", CATALOG]);
  const generated = dirname(outputs[0]!);
  for (const file of readdirSync(generated).map((name) => join(generated, name)))
    if (!outputs.includes(file)) rmSync(file, { recursive: true });
  if (stamp?.source !== source || stamp.projection !== projection)
    writeFileSync(STAMP, `${JSON.stringify({ source, projection })}\n`);
  console.log("ops-catalog: native operation projections are current");
}
