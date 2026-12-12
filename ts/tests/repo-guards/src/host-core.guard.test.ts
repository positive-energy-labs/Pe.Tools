/**
 * ADR 0072 portability gates for `@pe/host-core`, as configuration facts:
 * - Gate 1: the core compiles with no ambient Node types and declares no Node-only dependency.
 * - Gates 2 and 4 are wired into the source checkpoint (`scripts/gate.ts`).
 * - Its Drizzle is the desktop's Drizzle: one physical copy, or `CoreDb` stops accepting the
 *   desktop driver's database (a second peer-resolved copy makes Drizzle's classes nominally
 *   distinct). That is why the package lists `zod`, which it never imports: it pins Drizzle's
 *   optional zod peer to the workspace's, so pnpm resolves the same Drizzle instance.
 */
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vite-plus/test";

const TS = resolve(import.meta.dirname, "../../..");
const CORE = join(TS, "packages/host-core");

const tsconfig = (name: string) => {
  const read = ts.readConfigFile(join(CORE, name), ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  return read.config as { extends?: string; compilerOptions?: Record<string, unknown> };
};

/** Packages that only run on Node (or pull Node into the graph). Prefix entries end in `/`. */
const NODE_ONLY = [
  "@types/node",
  "@effect/platform-node",
  "@effect/platform-node-shared",
  "node-pty",
  "better-sqlite3",
  "ws",
  "@types/ws",
  "@pe/browser",
  "@pe/mcps",
  "@pe/host-internal",
  "@llamaindex/",
  "playwright-core",
  "pngjs",
  "@types/pngjs",
];

it("Gate 1: host-core compiles with no ambient Node types, against Web-standard libs", () => {
  const options = tsconfig("tsconfig.json").compilerOptions ?? {};
  expect(options.types).toEqual([]);
  const lib = (options.lib as string[]).map((entry) => entry.toLowerCase());
  expect(lib).toContain("es2023");
  expect(lib).toContain("webworker");
  expect(lib.some((entry) => entry.includes("node") || entry === "dom")).toBe(false);
});

it("Gate 4: the DO-compat probe extends the core config instead of loosening it", () => {
  const config = tsconfig("tsconfig.do-compat.json");
  expect(config.extends).toBe("./tsconfig.json");
  expect(config.compilerOptions?.types).toBeUndefined();
});

it("Gate 1: host-core declares no Node-only dependency in any field", () => {
  const manifest = JSON.parse(readFileSync(join(CORE, "package.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
  const declared = fields.flatMap((field) =>
    Object.keys((manifest[field] as Record<string, string> | undefined) ?? {}),
  );
  const offenders = declared.filter((name) =>
    NODE_ONLY.some((banned) =>
      banned.endsWith("/")
        ? name.startsWith(banned)
        : name === banned || name.startsWith(`${banned}/`),
    ),
  );
  expect(offenders).toEqual([]);
});

it("Gates 2 and 4 run in the source checkpoint", () => {
  const gate = readFileSync(join(TS, "scripts/gate.ts"), "utf8");
  expect(gate).toContain(`"scripts/check-neutral-bundle.ts"`);
  expect(gate).toContain(`"tsconfig.do-compat.json"`);
});

it("host-core resolves the same Drizzle copy as the desktop host", () => {
  const drizzle = (pkg: string) => realpathSync(join(TS, pkg, "node_modules/drizzle-orm"));
  expect(drizzle("packages/host-core")).toBe(drizzle("apps/host"));
  expect(drizzle("packages/host-core")).toBe(drizzle("packages/host-internal"));
});
