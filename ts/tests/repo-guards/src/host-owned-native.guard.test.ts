import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hostOwnedOpCatalog } from "@pe/host-contracts/catalog";
import { expect, test } from "vite-plus/test";

/*
 * A host-owned native (`scripts/host-answers.ts`: `rehearsal.native-run`, owned by `rehearsal.run`)
 * implements one host op and is reached only through it. Codegen keeps it out of every public list
 * and the doors refuse it by name; this holds the last way in, production code naming the key or
 * calling `RevitRead.owned` from anywhere but the owning op's one dispatch.
 */
const root = resolve(import.meta.dirname, "../../..");
/** Each host-owned native's one caller, and the module that decodes its wire for that caller. */
const owners: Readonly<Record<string, readonly string[]>> = {
  "rehearsal.native-run": [
    "apps/host/src/local/rehearsal-dispatch.ts",
    "packages/host-core/src/rehearsal/outcome.ts",
  ],
};
/** Where the key is declared, not called: the host-answer table and the generated projections. */
const declares = (path: string) =>
  path === "packages/host-contracts/scripts/host-answers.ts" || path.includes("/generated/");
const production = (path: string) =>
  /\.(ts|tsx)$/.test(path) &&
  !/(^|\/)tests?\//.test(path) &&
  !/\.(test|spec)\.tsx?$/.test(path) &&
  !declares(path);

const files = execFileSync(
  "git",
  ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages", "products"],
  { cwd: root, encoding: "utf8" },
)
  .split("\n")
  .filter(production);

test("every host-owned native has exactly one declared owner", () => {
  expect(hostOwnedOpCatalog.map((op) => op.key).sort()).toEqual(Object.keys(owners).sort());
});

test("only its owning dispatch names a host-owned native or calls RevitRead.owned", () => {
  const offenders = files.flatMap((path) => {
    const text = readFileSync(resolve(root, path), "utf8");
    return [
      ...Object.entries(owners)
        .filter(([key, owned]) => !owned.includes(path) && text.includes(`"${key}"`))
        .map(([key]) => `${path}: names host-owned native ${key}`),
      ...(/\.owned\(/.test(text) && !Object.values(owners).some((owned) => owned[0] === path)
        ? [`${path}: calls RevitRead.owned outside a host-owned native's dispatch`]
        : []),
    ];
  });
  expect(offenders).toEqual([]);
});
