import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vite-plus/test";

const TS = resolve(import.meta.dirname, "../../..");
const SETUPS = ["tests/isolated-home/global-setup.ts", "tests/isolated-home/setup.ts"];

const packages = ["apps", "packages"].flatMap((group) =>
  readdirSync(join(TS, group)).map((name) => join(TS, group, name)),
);

it("every package that depends on host-contracts runs its tests in an isolated home", () => {
  const unguarded = packages.filter((dir) => {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) return false;
    const {
      dependencies = {},
      devDependencies = {},
      name,
    } = JSON.parse(readFileSync(manifest, "utf8")) as Record<
      string,
      Record<string, string> | string
    >;
    const reaches =
      name === "@pe/host-contracts" ||
      "@pe/host-contracts" in (dependencies as object) ||
      "@pe/host-contracts" in (devDependencies as object);
    const { scripts = {} } = JSON.parse(readFileSync(manifest, "utf8"));
    if (!reaches || !scripts.test) return false;
    const configPath = join(dir, "vite.config.ts");
    if (!existsSync(configPath)) return true;
    const config = readFileSync(configPath, "utf8");
    return reaches && !SETUPS.every((setup) => config.includes(setup));
  });
  expect(unguarded.map((dir) => dir.slice(TS.length + 1))).toEqual([]);
});

it("the setup files exist", () => {
  for (const setup of SETUPS) expect(existsSync(join(TS, setup))).toBe(true);
});
