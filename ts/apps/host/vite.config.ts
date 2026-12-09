import { defineConfig } from "vite-plus";
import { browserGuardianPlugin } from "@pe/browser/build";
import { liteParseNativePlugin } from "@pe/mcps/build";
import { dirname, join } from "node:path";
import { receiptBuildDefines } from "./src/build-stamp.ts";
import { prepareSourceClosures } from "./src/source-closures.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  currentRouteStartupProjection,
  routeFolderCandidates,
  routeStartupOwner,
  routeStartupSourceHash,
  type RouteStartupProjection,
} from "@pe/web/route-startup";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const stampPath = join(import.meta.dirname, "node_modules", ".cache", "source-closures.json");
const diskClosures = () =>
  Object.fromEntries(
    routeFolderCandidates(checkout).flatMap((folder) => {
      const path = join(folder, "source-closure.generated.json");
      try {
        return [[path, readFileSync(path, "utf8")] as const];
      } catch {
        return [];
      }
    }),
  );
/** The freshness check hashes what git lists, and the producer finds routes by reading the folder. A route
 * folder git ignores is therefore invisible to the check, so the cache is off while one exists.
 * `git check-ignore` exits 1 when none of the paths is ignored. */
const noIgnoredRouteFolder = () =>
  spawnSync(
    "git",
    [
      "check-ignore",
      ...routeFolderCandidates(checkout).filter((folder) => existsSync(join(folder, "route.ts"))),
    ],
    { cwd: checkout },
  ).status === 1;
/** Test lane only (Vitest sets VITEST before it loads this file). The closure producer
 * (route-graphs.ts --builtin-closure-only) took ~45 s of every host test run before Vitest started.
 * Skip it while the disk closures are exactly the ones a stamp recorded and
 * `currentRouteStartupProjection` (the dev host's source-hash + closure-member check) still passes;
 * otherwise produce and stamp. Pack and source startup always produce. */
async function prepareTestSourceClosures() {
  // Neither read nor written while git ignores a route folder: a stamp made then would outlive the folder.
  if (!noIgnoredRouteFolder()) return prepareSourceClosures();
  try {
    const stamp = JSON.parse(readFileSync(stampPath, "utf8")) as RouteStartupProjection;
    const disk = diskClosures();
    if (
      JSON.stringify(Object.keys(disk).sort()) ===
        JSON.stringify(Object.keys(stamp.projections).sort()) &&
      Object.entries(stamp.projections).every(([path, text]) => disk[path] === text) &&
      currentRouteStartupProjection(checkout, stamp)
    )
      return;
  } catch {
    // No or malformed stamp: produce.
  }
  const before = routeStartupSourceHash(checkout);
  await prepareSourceClosures();
  // A source edit during closure generation invalidates the stamp.
  const sourceHash = routeStartupSourceHash(checkout);
  if (sourceHash !== before) return;
  const stamp: RouteStartupProjection = {
    checkout: routeStartupOwner(checkout),
    sourceHash,
    projections: diskClosures(),
  };
  mkdirSync(dirname(stampPath), { recursive: true });
  writeFileSync(`${stampPath}.${process.pid}`, JSON.stringify(stamp));
  try {
    renameSync(`${stampPath}.${process.pid}`, stampPath);
  } catch {
    // Windows refuses a rename over a file another run has open. That run holds an equally fresh stamp.
    rmSync(`${stampPath}.${process.pid}`, { force: true });
  }
}

// Knip imports the config to discover dependencies. It has no use for runtime closures.
if (process.env.PE_KNIP !== "1") {
  await (process.env.VITEST === "true" ? prepareTestSourceClosures() : prepareSourceClosures());
}

const browserTestFiles = ["tests/**/*.browser.test.{ts,tsx}"];
const hostTestFiles = ["tests/**/*.test.{ts,tsx}"];
const serialTestFiles = ["tests/host-binding.test.ts"];

const testDefaults = {
  // Tests import the host graph directly, so the source entry point never sets the lane.
  env: { PE_LANE: "dev" },
  testTimeout: 15_000,
  // Real HTTP and child processes need more than the default 1 s on a busy machine.
  expect: { poll: { timeout: 10_000 } },
  setupFiles: ["../../tests/isolated-home/setup.ts"],
};

// Pack and tests consume the same ignored producer output as source startup.
export default defineConfig(({ mode }) => ({
  pack:
    process.env.PE_BUILD_PLUGIN === "1"
      ? {
          entry: { "pe-plugin": "src/plugin.ts" },
          outDir: "dist",
          clean: ["dist"],
          format: "esm",
          platform: "node",
          shims: true,
          define: receiptBuildDefines("release"),
          outputOptions: {
            codeSplitting: false,
          },
          deps: {
            alwaysBundle: [/./],
            neverBundle: [/^node:/],
            onlyBundle: false,
          },
          loader: {
            ".wasm": "base64",
            ".scm": "text",
          },
        }
      : {
          entry: ["src/index.ts"],
          outDir: "dist-installed/bundle",
          clean: ["dist-installed"],
          shims: true,
          define: receiptBuildDefines("release"),
          plugins: [
            browserGuardianPlugin(join(import.meta.dirname, "dist-installed")),
            liteParseNativePlugin(join(import.meta.dirname, "dist-installed")),
          ],
          deps: {
            alwaysBundle: [/./],
            onlyBundle: false,
          },
          loader: {
            ".wasm": "base64",
            ".scm": "text",
          },
          exe: {
            fileName: "Pe.Host",
            outDir: "dist-installed",
          },
        },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {},
  test: {
    ...testDefaults,
    globalSetup: ["../../tests/isolated-home/global-setup.ts", "./tests/build-kit.global-setup.ts"],
    ...(mode === "browser"
      ? {
          include: browserTestFiles,
          // Browser fixtures reserve 8 GiB each.
          fileParallelism: false,
        }
      : {
          projects: [
            {
              // Each file owns its product home, service files and loopback listener.
              test: {
                ...testDefaults,
                name: "host",
                include: hostTestFiles,
                exclude: [...browserTestFiles, ...serialTestFiles],
                maxWorkers: 4,
              },
            },
            {
              // Keep the installed-port check alone.
              test: {
                ...testDefaults,
                name: "host-lifecycle",
                include: serialTestFiles,
                fileParallelism: false,
              },
            },
          ],
        }),
  },
}));
