/**
 * The LOC ceiling is a product rule, not a style preference: the UI base is the theoretical minimum
 * code that keeps the spirit of Pe's capabilities (owner, 2026-12-09). Ceilings only ever go down.
 * Counted: non-blank, non-comment lines of .ts/.tsx/.css under src/<family>. Tests do not count.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const CEILINGS: Record<string, number> = {
  ground: 249,
  overlay: 250,
  list: 577,
  pane: 298,
  write: 520,
  teach: 298,
  editor: 444,
};
const TOTAL = 2636;

const src = join(import.meta.dirname, "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx|css)$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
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

export const familyLines = (family: string) =>
  files(join(src, family)).reduce((sum, path) => sum + codeLines(path), 0);

describe("LOC ceilings", () => {
  for (const [family, ceiling] of Object.entries(CEILINGS)) {
    it(`${family} ≤ ${ceiling}`, () => {
      expect(familyLines(family)).toBeLessThanOrEqual(ceiling);
    });
  }
  it(`total ≤ ${TOTAL}`, () => {
    const total = Object.keys(CEILINGS).reduce((sum, family) => sum + familyLines(family), 0);
    expect(total).toBeLessThanOrEqual(TOTAL);
  });
  it("no family imports @pe/kit or @base-ui", () => {
    for (const path of files(src)) {
      const text = readFileSync(path, "utf8");
      expect(text, path).not.toMatch(/from ["']@pe\/kit/);
      expect(text, path).not.toMatch(/from ["']@base-ui/);
    }
  });
});
