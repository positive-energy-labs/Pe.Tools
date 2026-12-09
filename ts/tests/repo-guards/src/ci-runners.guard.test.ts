import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { isAlias, isMap, isScalar, parseDocument, visit } from "yaml";

test("GitHub Actions workflows isolate NuGet restore credentials", () => {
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
  }
});

// Agents push branches only to move work between machines, so a wildcard push trigger bills every
// handoff (Dec 2026: $319 in six days). Only these push-dispatched lanes may match a pattern.
const WILDCARD_PUSH_ALLOWLIST: Record<string, string[]> = {
  "place.yml": ["offload/**"],
  "installer-candidate.yml": ["candidate/installer/**"],
};

test("workflow push triggers name branches literally outside the dispatch allowlist", () => {
  const workflows = resolve(import.meta.dirname, "../../../../.github/workflows");
  for (const name of readdirSync(workflows).filter((file) => /\.ya?ml$/.test(file))) {
    const document = parseDocument(readFileSync(resolve(workflows, name), "utf8"));
    const on: unknown = document.toJS().on;
    const events = typeof on === "string" ? [on] : Array.isArray(on) ? on : [];
    // A bare `push` event, `branches-ignore`, or a push with no branches or tags runs on every branch.
    expect(events, `${name} must not trigger on every branch push`).not.toContain("push");
    const push = isRecord(on) ? on.push : undefined;
    if (!isRecord(push)) {
      expect(push, `${name} must not trigger on every branch push`).not.toBe(null);
      continue;
    }
    expect(push, `${name} must list push branches, not ignore some`).not.toHaveProperty(
      "branches-ignore",
    );
    expect(
      push.branches != null || push.tags != null,
      `${name} push trigger must list its branches`,
    ).toBe(true);
    const allowed = WILDCARD_PUSH_ALLOWLIST[name] ?? [];
    const branches = [push.branches ?? []].flat().map(String);
    expect(
      branches.filter((branch) => /[*?[\]!+]/.test(branch) && !allowed.includes(branch)),
      `${name} push branches must be literal names`,
    ).toEqual([]);
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
