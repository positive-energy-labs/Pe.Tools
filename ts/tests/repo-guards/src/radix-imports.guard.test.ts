/**
 * `@base-ui` is the kit's one headless-primitive family. `cmdk` drags `@radix-ui/*` in as its own
 * transitive dependency; that stays inside cmdk. No tracked `ts/` source imports `@radix-ui/*`
 * directly (crusade one-surface-20261208, B2-2).
 */
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";

const IMPORT = String.raw`(from|import|require)\s*\(?\s*["']@radix-ui/`;

test("no ts/ source imports @radix-ui/* directly", () => {
  let hits = "";
  try {
    // `git grep` reads tracked files only, so cmdk's own copy under node_modules never matches.
    hits = execFileSync("git", ["grep", "-nE", IMPORT, "--", ":/ts"], {
      cwd: dirname(fileURLToPath(import.meta.url)),
      encoding: "utf8",
    });
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error; // 1 = no matches
  }
  expect(hits.split("\n").filter(Boolean), "import the @base-ui primitive instead").toEqual([]);
});
