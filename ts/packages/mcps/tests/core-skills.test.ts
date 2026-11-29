import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { corePeaSkills } from "../src/pea/core-skills.generated.ts";
import { bundledPeaSkills, retiredPeaSkillNames } from "../src/pea/skills.ts";

test("core-skills.generated.ts matches scope: core skills under .agents/skills verbatim", () => {
  const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
  const skillsDir = join(repoRoot, ".agents", "skills");
  const expected: { name: string; content: string }[] = [];

  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    const raw = readFileSync(join(skillsDir, entry.name, "SKILL.md"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    const fm = raw.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
    if (/^scope:\s*core\s*$/m.test(fm)) {
      expected.push({ name: entry.name, content: `${raw.trimEnd()}\n` });
    }
  }
  expected.sort((a, b) => a.name.localeCompare(b.name));

  expect(expected.map((s) => s.name)).toEqual(["grill", "muse", "show-me"]);
  expect(corePeaSkills).toEqual(expected);
  for (const core of expected) {
    expect(bundledPeaSkills).toContainEqual(core);
  }
  for (const retired of [
    "settle-intent",
    "diagnose-revit-behavior",
    "prove-revit-change",
    "teach-revit-mechanism",
  ]) {
    expect(retiredPeaSkillNames).toContain(retired);
    expect(bundledPeaSkills.some((s) => s.name === retired)).toBe(false);
  }
});
