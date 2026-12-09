/**
 * Consumer-leak ratchet. The per-family ceilings in ceiling.test.ts meter @pe/ui alone; lines cut
 * there must not reappear in web-kernel, the app frame, or product web packages. The sum across
 * every UI-bearing root only goes down from the 2026-12-09 baseline (main 12b020395), measured
 * with the same non-blank, non-comment formula. Lower BASELINE as slices land; never raise it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const TS = join(import.meta.dirname, "..", "..", "..");
const ROOTS = [
  "packages/kit/src",
  "packages/ui/src",
  "packages/web-kernel/src",
  "apps/web/src/frame",
  "apps/web/src/design-system",
  "apps/web/src/components",
  "products/duct-systems/web/src",
  "products/ducts/web/src",
  "products/fans/web/src",
];
// Strangler headroom: kit (ADR 0069 old base) and @pe/ui coexist until ub-delete-kit, so the
// baseline carries ui's full ceiling total (tests/ceiling.test.ts TOTAL). Drop the + 2_892 and
// re-measure when kit is deleted; never raise either number.
const BASELINE = 40_214 + 2_892;

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory())
      return name === "node_modules" || name === "dist" || name === "tests" || name === "__tests__"
        ? []
        : files(path);
    if (!/\.(ts|tsx|css)$/.test(name) || name.endsWith(".d.ts")) return [];
    return /\.(test|spec)\./.test(name) ? [] : [path];
  });
}

function codeLines(path: string): number {
  let inBlock = false;
  let count = 0;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (inBlock) {
      if (line.includes("*/")) inBlock = false;
      continue;
    }
    if (line === "" || line.startsWith("//")) continue;
    if (line.startsWith("/*")) {
      if (!line.includes("*/")) inBlock = true;
      continue;
    }
    count++;
  }
  return count;
}

describe("net UI code never grows", () => {
  it(`kit + ui + web-kernel + frame + product web ≤ ${BASELINE}`, () => {
    const perRoot = ROOTS.map(
      (root) =>
        [root, files(join(TS, root)).reduce((sum, path) => sum + codeLines(path), 0)] as const,
    );
    const total = perRoot.reduce((sum, [, n]) => sum + n, 0);
    expect(total, perRoot.map(([r, n]) => `${n} ${r}`).join("\n")).toBeLessThanOrEqual(BASELINE);
  });
});
