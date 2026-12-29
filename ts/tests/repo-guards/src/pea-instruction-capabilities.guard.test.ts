import { expect, test } from "vite-plus/test";
import { capabilityFamilyIds } from "@pe/host-contracts/agent";
import { buildCapabilities } from "@pe/product-catalog/capability-rows";
import { bundledPeaSkills } from "@pe/product-catalog/skills";
import { scriptSourceRevision } from "../../../apps/host/src/script-revision.ts";
import { builtinPeaSkillSnapshots } from "../../../apps/host/src/catalog/skill-publication.ts";
import { capabilityMap, toldFamilies } from "../../../packages/mcps/src/pea/capability-map.ts";
import {
  peaAgentInstructions,
  peaAgentOpening,
} from "../../../packages/mcps/src/pea/instructions.ts";

const rows = buildCapabilities(
  { ops: [], routes: [], packages: [], skills: builtinPeaSkillSnapshots() },
  scriptSourceRevision,
);

const catalog = new Set(rows.map((row) => row.key));
const skillPrefix = "skill:@product/skills/";

test("every concrete capability key in Pea instructions resolves in the catalog", () => {
  const named = [
    ...peaAgentInstructions.matchAll(
      /\b(?:route|op|skill|script|page|member):(?:@[a-zA-Z0-9_/-]+|[a-zA-Z][a-zA-Z0-9_.-]*)/g,
    ),
  ].map(([key]) => key.replace(/\.$/, ""));
  expect([...new Set(named)].filter((key) => key !== skillPrefix && !catalog.has(key))).toEqual([]);
});

test("the always-loaded map tells Pea every family and every bundled skill", () => {
  expect(capabilityFamilyIds.filter((family) => !toldFamilies.has(family))).toEqual([]);
  expect(
    rows.flatMap((row) => (row.family && !toldFamilies.has(row.family) ? [row.key] : [])),
  ).toEqual([]);
  const named = [...capabilityMap.matchAll(/^- .*\[([^\]]+)\]$/gm)].flatMap(([, names]) =>
    names!.split(", "),
  );
  expect(named.toSorted()).toEqual(bundledPeaSkills.map((skill) => skill.name).toSorted());
  expect(named.filter((name) => !catalog.has(skillPrefix + name))).toEqual([]);
});

test("a map line enters the prompt only when other text leaves", () => {
  expect(capabilityMap.length).toBeLessThanOrEqual(2_800);
  expect(peaAgentInstructions.length).toBeLessThanOrEqual(11_400);
});

test("the map and the posture survive a client that cuts instructions at 4,000 characters", () => {
  expect(peaAgentInstructions.startsWith(peaAgentOpening)).toBe(true);
  expect(peaAgentOpening).toContain(capabilityMap);
  expect(peaAgentOpening.length).toBeLessThanOrEqual(4_000);
});
