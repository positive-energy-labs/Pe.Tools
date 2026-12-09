/**
 * The attention owner's LOC ceiling (COHESION rule 14, teach Q6): 160 code lines, so moving subject
 * state out of `@pe/ui` cannot be used to dodge teach's ceiling. Counted the way
 * `packages/ui/tests/ceiling.test.ts` counts: non-blank, non-comment lines. Ceilings only go down.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";

const CEILING = 160;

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

it(`attention ≤ ${CEILING}`, () => {
  expect(codeLines(join(import.meta.dirname, "..", "src", "attention.tsx"))).toBeLessThanOrEqual(
    CEILING,
  );
});
