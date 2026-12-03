import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { isMap, parseDocument } from "yaml";

test("GitHub Actions jobs use Blacksmith runners", () => {
  const workflows = resolve(import.meta.dirname, "../../../../.github/workflows");
  for (const name of readdirSync(workflows).filter((file) => /\.ya?ml$/.test(file))) {
    const document = parseDocument(readFileSync(resolve(workflows, name), "utf8"));
    expect(document.errors, name).toEqual([]);
    const jobs = document.get("jobs");
    expect(isMap(jobs), name).toBe(true);
    if (!isMap(jobs)) continue;
    for (const { key, value } of jobs.items) {
      if (!isMap(value) || !value.has("runs-on")) continue;
      const runner = value.get("runs-on");
      expect(runner, `${name} job ${String(key)}`).toMatch(/^blacksmith-[a-z0-9-]+$/);
    }
  }
});
