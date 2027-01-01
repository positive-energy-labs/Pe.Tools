import { contributionKey, contributionSourceSchema } from "@pe/host-contracts/agent";
import { z } from "zod";

type ContributionSource = z.infer<typeof contributionSourceSchema>;

export type SkillFile = { path: string; bytes: Uint8Array; sha256: string };
export type SkillHome = "product" | "user" | "firm" | "project";
export type SkillSnapshot = {
  key: string;
  name: string;
  home: SkillHome;
  content: string;
  files: SkillFile[];
  package: ContributionSource;
};

export function skillSnapshot(
  packageId: string,
  name: string,
  files: SkillFile[],
  home: SkillHome,
): SkillSnapshot {
  const entry = files.find((f) => f.path === "SKILL.md");
  if (!entry) throw Error(`Skill ${name} has no SKILL.md`);
  return {
    key: contributionKey({ kind: "skill", packageId, path: `skills/${name}` }),
    name,
    home,
    content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(entry.bytes),
    files,
    package: { id: packageId, path: `skills/${name}/SKILL.md`, sha256: entry.sha256 },
  };
}
