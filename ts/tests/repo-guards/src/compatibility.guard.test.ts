import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { root } from "./unification-2-census.ts";
import allowances from "./compatibility.baseline.json" with { type: "json" };

const compatibility = /^(?:\/\/[\s/]*|\/\*+\s*|\*\s*).*\b(?:legacy|older)\b/i;
const optionalIdentity =
  /\b\w*(?:identity|fence|basis|documentKey|documentAct|\bact)\s*(?:\?\s*:|:\s*[^;]*(?:\.optional\s*\())/i;
const partialSchema = /\.partial\s*\(/;
const partialIdentity =
  /\bPartial\s*<.*(?:DocumentActTarget|DocumentKey|OpenFence|HostSessionScope|["'](?:key|documentKey|documentAct|identity|fence|basis)["'])/;
const optionalIdentityType =
  /\?\s*:\s*(?:DocumentKey\b|OpenFence\b|HostSessionScope\[["']documentKey["']\])/;
const fenceFallback = /\?\?\s*document\??\.fence\b/;
const retainedPermission = /^\/\/ Greenfield exception: no writer emits this kind/;
const retainedText = /"Legacy Full-access approval is historical evidence only/;
const optionalActSpread = /\.\.\.\(target\.key && target\.fence/;

test("compatibility comments and optional identity allowances can only shrink", () => {
  const paths = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "ts/apps",
      "ts/packages",
    ],
    { cwd: root, encoding: "utf8" },
  ).split("\0");
  const actual = new Map<string, number>();
  for (const file of new Set(paths)) {
    if (!/\.tsx?$/.test(file) || /(?:\.(?:test|fixture)[.-]|\/(?:tests?|generated)\/)/.test(file))
      continue;
    if (!existsSync(resolve(root, file))) continue;
    for (const raw of readFileSync(resolve(root, file), "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (
        compatibility.test(line) ||
        optionalIdentity.test(line) ||
        partialSchema.test(line) ||
        partialIdentity.test(line) ||
        optionalIdentityType.test(line) ||
        fenceFallback.test(line) ||
        retainedPermission.test(line) ||
        retainedText.test(line) ||
        optionalActSpread.test(line)
      ) {
        const hit = file + " | " + line;
        actual.set(hit, (actual.get(hit) ?? 0) + 1);
      }
    }
  }
  const expected = new Map<string, number>();
  // A slice's merge must remove entries from its bucket as the code disappears.
  for (const bucket of Object.values(allowances)) {
    for (const entry of bucket) {
      const hit = typeof entry === "string" ? entry : entry.hit;
      expected.set(hit, (expected.get(hit) ?? 0) + 1);
    }
  }
  expect(
    [...actual].filter(([hit, count]) => (expected.get(hit) ?? 0) < count),
    "New occurrences",
  ).toEqual([]);
  expect(
    [...expected].filter(([hit, count]) => (actual.get(hit) ?? 0) < count),
    "Remove stale allowances",
  ).toEqual([]);
});
