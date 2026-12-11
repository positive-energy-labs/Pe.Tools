/**
 * The attention owner's LOC ceiling (COHESION rule 14, teach Q6), so moving subject state out of
 * `@pe/ui` cannot be used to dodge teach's ceiling. 160 → 171 measured at `ub-delete-kit`, when kit's
 * citation, document context and subject-text scope moved in and one compression pass ran. Counted the way
 * `packages/ui/tests/ceiling.test.ts` counts: non-blank, non-comment lines. Ceilings only go down.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";

const CEILING = 171;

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
