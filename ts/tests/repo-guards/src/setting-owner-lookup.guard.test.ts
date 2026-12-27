import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";

const repo = resolve(import.meta.dirname, "../../../..");
const assembly = new Set([
  "ts/packages/host-contracts/src/agent/product.ts",
  "ts/packages/product-catalog/src/settings-registry.ts",
  "ts/tests/repo-guards/src/setting-owner-lookup.guard.test.ts",
]);

it("setting owners are reached through the lookup assembled from product records", () => {
  const users = execFileSync("git", ["grep", "-lw", "settingOwners", "--", "ts", "examples"], {
    cwd: repo,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file && !assembly.has(file));
  expect(users).toEqual([]);
  expect(
    readFileSync(resolve(repo, "ts/packages/product-catalog/src/settings-registry.ts"), "utf8"),
  ).toContain("settingOwner: (name: string): SettingOwner | undefined");
});
