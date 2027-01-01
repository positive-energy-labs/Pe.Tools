import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { bundledPeaSkills } from "@pe/product-catalog/skills";
import {
  skillSnapshot,
  type SkillFile,
  type SkillHome,
  type SkillSnapshot,
} from "@pe/product-catalog/skill-snapshot";
import { podHome, type AdmittedPackage, type captureDirectory } from "../pod-index.ts";

const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export function builtinPeaSkillSnapshots(): SkillSnapshot[] {
  return bundledPeaSkills.map((s) => {
    const bytes = Buffer.from(`${s.content.trimEnd()}\n`);
    return skillSnapshot(
      "product",
      s.name,
      [{ path: "SKILL.md", bytes, sha256: hash(bytes) }],
      "product",
    );
  });
}

export async function readPodSkills(
  pods: readonly AdmittedPackage[],
  homeOf: (pod: AdmittedPackage) => SkillHome,
): Promise<{ skills: SkillSnapshot[]; notices: string[] }> {
  const skills: SkillSnapshot[] = [];
  const notices: string[] = [];
  for (const pod of pods)
    for (const { kind, path } of pod.contributions) {
      if (kind !== "skill") continue;
      const prefix = `${path}/`;
      try {
        const members = pod.members.filter((m) => m.path.startsWith(prefix));
        skills.push(
          skillSnapshot(
            pod.id,
            path.slice(path.lastIndexOf("/") + 1),
            members.map((m) => skillFile({ ...m, path: m.path.slice(prefix.length) })),
            homeOf(pod),
          ),
        );
      } catch (error) {
        notices.push(
          `${pod.id}/${path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  return { skills, notices };
}

export async function readPeaSkills(options: {
  home: string | undefined;
  pods: readonly AdmittedPackage[];
  builtins: readonly SkillSnapshot[];
  capture: typeof captureDirectory;
}): Promise<{ skills: SkillSnapshot[]; notices: string[] }> {
  const skills = [...options.builtins];
  const notices: string[] = [];
  const attempt = async (source: string, read: () => Promise<void>) => {
    try {
      await read();
    } catch (error) {
      notices.push(`${source}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (options.home) {
    const root = join(options.home, "Skills");
    await attempt(root, async () => {
      for (const name of await skillFolders(root))
        await attempt(join(root, name), async () => {
          const { members, diagnostics } = await options.capture(join(root, name));
          const errors = diagnostics.filter((d) => d.severity === "error");
          if (errors.length) throw Error(errors.map((d) => `${d.path}: ${d.message}`).join("; "));
          skills.push(skillSnapshot("skills", name, members.map(skillFile), "user"));
        });
    });
  }
  const podSkills = await readPodSkills(options.pods, (pod) =>
    podHome(pod.directory)?.tier === "firm" ? "firm" : "user",
  );
  skills.push(...podSkills.skills);
  notices.push(...podSkills.notices);
  return { skills, notices };
}

const skillFile = ({ path, bytes, sha256 }: SkillFile): SkillFile => ({ path, bytes, sha256 });

async function skillFolders(root: string) {
  try {
    if ((await lstat(root)).isSymbolicLink()) throw Error("The Skills folder cannot be a link");
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
