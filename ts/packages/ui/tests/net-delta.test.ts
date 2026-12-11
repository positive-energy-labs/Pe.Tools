/**
 * Consumer-leak ratchet. The per-family ceilings in ceiling.test.ts meter @pe/ui alone; lines cut
 * there must not reappear in web-kernel, the app frame, or product web packages. The sum across
 * every UI-bearing root only goes down once its baseline includes the behavior this branch ships.
 * Lower BASELINE as slices land; count non-blank, non-comment lines.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const TS = join(import.meta.dirname, "..", "..", "..");
const ROOTS = [
  "packages/ui/src",
  "packages/ui/page",
  "packages/web-kernel/src",
  "apps/web/src/frame",
  "apps/web/src/design-system",
  "apps/web/src/components",
  "apps/web/src/routes",
  "apps/web/src/work",
  "products/duct-systems/web/src",
  "products/ducts/web/src",
  "products/fans/web/src",
];
// Re-baselined 2026-12-09 at the tracer (ub-tracer, b84651c38): the roots gained the app's routes,
// work and the ui.css seam, which the strangler's glue lives in. Before that: 40_214 (main 12b020395)
// + 2_541 (@pe/ui's ceiling total) as coexistence headroom. Lowered 2026-12-09 at the close of
// ub-routes (c2fc9690d): measured 50_601 with every route on @pe/ui and kit still present.
// Re-measured 2026-12-09 at ub-delete-kit: kit's root and the ui.css seam dropped, packages/ui/page
// (the Pages door that replaced kit's browser.ts) added; 35_392 at the slice's last commit, no headroom.
// Family gap round (2026-12-09): measured 35_390, every fix paid by folding.
// App fix round (2026-12-10): measured 35_282; the round's 34 lines paid by deleting dead exports
// (web-kernel subject/subject-set/activity/scene/affine-frame, ducts calc/cell-focus).
// Wave 1 ports that baseline across the foundation closeout. The target branch also carries
// Aperture setup, explicit Revit destinations, address-bound feeds, capture availability and
// settings draft hashes. Re-measured with those behaviors intact and no headroom.
// w1-host-floor (f9a8009e7) added +1 net line in apps/web/src/work/host-reading.ts; w3a-ui-manifest-contract retires this guard.
const BASELINE = 35_595;

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  if (!statSync(dir).isDirectory()) return [dir];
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
  it(`ui + web-kernel + frame + product web ≤ ${BASELINE}`, () => {
    const perRoot = ROOTS.map(
      (root) =>
        [root, files(join(TS, root)).reduce((sum, path) => sum + codeLines(path), 0)] as const,
    );
    const total = perRoot.reduce((sum, [, n]) => sum + n, 0);
    expect(total, perRoot.map(([r, n]) => `${n} ${r}`).join("\n")).toBeLessThanOrEqual(BASELINE);
  });
});
