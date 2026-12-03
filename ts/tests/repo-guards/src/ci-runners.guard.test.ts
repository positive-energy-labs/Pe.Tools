import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { isAlias, isMap, isScalar, parseDocument, visit } from "yaml";

test("GitHub Actions jobs use Blacksmith and isolate NuGet restore credentials", () => {
  const workflows = resolve(import.meta.dirname, "../../../../.github/workflows");
  for (const name of readdirSync(workflows).filter((file) => /\.ya?ml$/.test(file))) {
    const document = parseDocument(readFileSync(resolve(workflows, name), "utf8"));
    expect(document.errors, name).toEqual([]);
    let usesFeedCredential = false;
    visit(document, {
      Map(_, map) {
        const env = map.get("env", true);
        const variables = isAlias(env) ? env.resolve(document) : env;
        if (isMap(variables) && variables.has("MSBUILDDISABLENODEREUSE")) {
          expect(
            variables.get("MSBUILDDISABLENODEREUSE"),
            `${name} must disable MSBuild node reuse in every environment that sets it`,
          ).toBe("1");
        }
        if (
          isMap(variables) &&
          variables.items.some(
            ({ key }) =>
              isScalar(key) &&
              typeof key.value === "string" &&
              key.value.startsWith("NuGetPackageSourceCredentials_"),
          )
        ) {
          usesFeedCredential = true;
        }
      },
    });
    if (usesFeedCredential) {
      expect(
        document.getIn(["env", "MSBUILDDISABLENODEREUSE"]),
        `${name} must disable MSBuild node reuse when supplying a NuGet feed credential`,
      ).toBe("1");
    }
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
