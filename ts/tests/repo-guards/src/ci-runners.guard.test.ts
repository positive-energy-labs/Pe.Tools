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
    // Resolved jobs, so an aliased job is checked as GitHub sees it. A job without its own string
    // `runs-on` (a reusable `uses:` call, a `<<:` merge key, a list or a group) fails closed.
    const jobs: unknown = document.toJS().jobs;
    expect(isRecord(jobs), name).toBe(true);
    if (!isRecord(jobs)) continue;
    for (const [key, job] of Object.entries(jobs)) {
      const runner = isRecord(job) ? job["runs-on"] : undefined;
      // Any core count and OS image, optionally Blacksmith's documented flex-scheduling suffix;
      // anything else (ubuntu-latest, windows-latest) silently falls back to GitHub-hosted runners.
      expect(
        typeof runner === "string" &&
          /^blacksmith-\d+vcpu-[a-z0-9-]+(;scheduling=flex)?$/.test(runner),
        `${name} job ${key} runs-on ${JSON.stringify(runner)} must be one Blacksmith label`,
      ).toBe(true);
    }
  }
});

// Agents push branches only to move work between machines, so a wildcard push trigger bills every
// handoff (Dec 2026: $319 in six days). Only these push-dispatched lanes may match a pattern.
const WILDCARD_PUSH_ALLOWLIST: Record<string, string[]> = {
  "place.yml": ["offload/**"],
  "installer-candidate.yml": ["candidate/installer/**"],
};

// Every other event (pull_request, pull_request_target, schedule, workflow_run, ...) scales with
// pushes or time, not landings. Add a workflow's event here only with a one-line reason.
const EVENT_ALLOWLIST: Record<string, Record<string, string>> = {};

const PUSH_KEYS = ["branches", "paths", "paths-ignore"];

test("workflows trigger only on named branch pushes and by hand", () => {
  const workflows = resolve(import.meta.dirname, "../../../../.github/workflows");
  for (const name of readdirSync(workflows).filter((file) => /\.ya?ml$/.test(file))) {
    const document = parseDocument(readFileSync(resolve(workflows, name), "utf8"));
    const on: unknown = document.toJS().on;
    // `on: push` and `on: [push]` are shorthand for a push trigger with no filter.
    const events: Record<string, unknown> = isRecord(on)
      ? on
      : Object.fromEntries([on ?? []].flat().map((event) => [String(event), null]));
    const allowed = ["push", "workflow_dispatch", ...Object.keys(EVENT_ALLOWLIST[name] ?? {})];
    expect(
      Object.keys(events).filter((event) => !allowed.includes(event)),
      `${name} events outside push and workflow_dispatch`,
    ).toEqual([]);
    if (!("push" in events)) continue;
    const push = events.push;
    // A push with no branch filter, `branches-ignore`, or `tags` runs on pushes nobody named.
    expect(isRecord(push), `${name} push trigger must be a map naming its branches`).toBe(true);
    if (!isRecord(push)) continue;
    expect(
      Object.keys(push).filter((key) => !PUSH_KEYS.includes(key)),
      `${name} push filters other than branches and paths`,
    ).toEqual([]);
    const branches = [push.branches ?? []].flat().map(String);
    expect(branches.length, `${name} push trigger must list its branches`).toBeGreaterThan(0);
    const patterns = WILDCARD_PUSH_ALLOWLIST[name] ?? [];
    expect(
      branches.filter((branch) => /[*?[\]!+]/.test(branch) && !patterns.includes(branch)),
      `${name} push branches must be literal names`,
    ).toEqual([]);
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
