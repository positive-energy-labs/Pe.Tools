/**
 * Gate 2 (ADR 0072): the portable core bundles for a Worker. Each target is bundled with Rolldown
 * on `platform: "neutral"` under the workerd export conditions; the gate fails on any `node:*` or
 * bare Node builtin import, and on any import the bundler cannot resolve, anywhere in the graph.
 * Nothing is written: the bundle is generated in memory and dropped.
 */
import { spawnSync } from "node:child_process";
import { createRequire, isBuiltin } from "node:module";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Rolldown } from "vite-plus";

const root = resolve(import.meta.dirname, "..");

/**
 * The core and product entries that must stay Worker-portable.
 */
const NEUTRAL_TARGETS = [
  "packages/host-core/src/index.ts",
  "packages/host-core/src/fleet/index.ts",
  "packages/host-core/src/journal/index.ts",
  "packages/host-core/src/cache/index.ts",
  "packages/host-core/src/history/index.ts",
  "packages/host-core/src/reads/index.ts",
  "packages/host-core/src/homes/index.ts",
  "products/ducts/host/src/duct-systems/index.ts",
  "products/ducts/host/src/duct-systems/product.ts",
  "products/ducts/host/src/index.ts",
  "products/ducts/host/src/product.ts",
  "products/families/host/src/index.ts",
  "products/ducts/host/src/fans/index.ts",
  "products/ducts/host/src/fans/product.ts",
  "products/rooms/host/src/index.ts",
  "products/rooms/host/src/product.ts",
] as const;

// Rolldown ships inside vite-plus's core; resolve it the way the repo's other tool probes do.
const vitePlus = createRequire(import.meta.url).resolve("vite-plus/package.json");
const rolldownEntry = createRequire(vitePlus).resolve("@voidzero-dev/vite-plus-core/rolldown");
const { rolldown } = (await import(pathToFileURL(rolldownEntry).href)) as {
  rolldown: typeof Rolldown.rolldown;
};

const failures: string[] = [];
for (const target of NEUTRAL_TARGETS) {
  const problems: string[] = [];
  const bundle = await rolldown({
    input: resolve(root, target),
    platform: "neutral",
    // Wrangler's resolution: workerd conditions, then `module`/`main` for packages without exports.
    resolve: { conditionNames: ["workerd", "import", "default"], mainFields: ["module", "main"] },
    logLevel: "warn",
    onLog: (_level, log) => {
      if (log.code === "UNRESOLVED_IMPORT") problems.push(`unresolved import: ${log.message}`);
    },
    plugins: [
      {
        name: "pe-neutral-gate",
        resolveId: (source, importer) => {
          if (source.startsWith("node:") || isBuiltin(source)) {
            const from = importer ? relative(root, importer) : "(entry)";
            problems.push(`Node builtin "${source}" imported by ${from}`);
            // Mark it external so the walk continues and every offender is listed in one run.
            return { id: source, external: true };
          }
          return null;
        },
      },
    ],
  }).catch((error: unknown) => {
    problems.push(`bundle failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  });
  if (bundle) {
    const { output } = await bundle.generate({ format: "esm" });
    await bundle.close();
    // Anything the bundle still imports was left external: in a Worker it would not resolve.
    for (const chunk of output)
      if (chunk.type === "chunk")
        for (const spec of chunk.imports)
          if (!problems.some((problem) => problem.includes(`"${spec}"`)))
            problems.push(`external import left in bundle: "${spec}"`);
  }
  if (problems.length) {
    failures.push(target);
    console.error(`neutral bundle RED: ${target}`);
    for (const problem of problems) console.error(`  - ${problem}`);
  } else console.log(`neutral bundle green: ${target}`);
}
const familiesTypes = spawnSync(
  process.execPath,
  [
    createRequire(import.meta.url).resolve("typescript/bin/tsc"),
    "--project",
    resolve(root, "products/families/host/tsconfig.neutral.json"),
  ],
  { stdio: "inherit" },
);
if (familiesTypes.status === 0) console.log("neutral types green: @pe/families-host");
else failures.push("@pe/families-host types");
process.exitCode = failures.length ? 1 : 0;
