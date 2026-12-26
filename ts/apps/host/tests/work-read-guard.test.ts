import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";

const TS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const COMMAND_DEFINER = /\b(?:defineCommand|productWorkWrite)\s*\(/;
const DIRECT_WORK_READ = /\b(?:workspace!?\.(?:read|view)|readWork|readThreadWork)\s*\(/g;

function walk(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "generated")
      continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".d.ts") &&
      !full.includes("/tests/")
    )
      found.push(full);
  }
  return found;
}

const KNOWN_PUBLICATION_READS: Record<string, number> = {
  "apps/host/src/command-registry.ts": 1,
  "apps/host/src/settings-file-work.ts": 3,
  "apps/host/src/slots/findings.ts": 2,
  "apps/host/src/work-start.ts": 1,
  "products/families/host/src/family-actions.ts": 4,
};

test("command files read staged Work only through WorkRead.get or readProductWork", () => {
  const actual: Record<string, number> = {};
  for (const file of walk(TS_ROOT)) {
    const source = readFileSync(file, "utf8");
    if (!COMMAND_DEFINER.test(source)) continue;
    const hits = source.match(DIRECT_WORK_READ);
    if (hits?.length) actual[relative(TS_ROOT, file).replaceAll("\\", "/")] = hits.length;
  }
  expect(actual).toEqual(KNOWN_PUBLICATION_READS);
});
