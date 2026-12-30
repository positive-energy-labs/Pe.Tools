import { corePeaSkills } from "./core-skills.generated.ts";
import { discoveredSkills, productGuides } from "./guides.generated.ts";

export { parameterTableExample, podApplyExample, podExample } from "./skill-examples.ts";

export interface BundledPeaSkill {
  name: string;
  content: string;
}

export const bundledPeaSkills: readonly BundledPeaSkill[] = [
  ...corePeaSkills,
  ...discoveredSkills,
  ...productGuides.flatMap((guide) => guide.skills),
];
