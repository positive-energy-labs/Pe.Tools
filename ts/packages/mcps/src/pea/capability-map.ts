import {
  capabilityFamilyIds,
  capabilityFamilyOf,
  type CapabilityFamily,
} from "@pe/host-contracts/agent";
import { bundledPeaSkills } from "@pe/product-catalog/skills";

const familyUnlocks: Record<CapabilityFamily, string> = {
  revit: "start, restart or stop Revit and recover a frozen one.",
  popups: "read the window blocking Revit and clear it.",
  models: "open any model, local or cloud; try an idea on a detached copy beside the real one.",
  sync: "save, sync with central, give back what is checked out, close.",
  autodesk: "ACC and Autodesk's APIs through Revit's sign-in: projects, files, versions.",
  look: "read anything in a model, panels and circuits included, and show it: zoom, isolate, capture, why it is hidden.",
  values:
    "fill in or fix parameters, schedules and key tables in bulk; the person sees and can undo each change.",
  decisions: "record what was decided and why, with its source page, where the team reads it.",
  space:
    "will it fit, what is in the way, is a clearance free, links included; captured answers outlive Revit.",
  changes: "what moved, appeared or vanished between two syncs.",
  alternatives: "fork a design, rehearse an edit without keeping it, compare both sides.",
  day: "what the person worked on, when and how long, in Revit, Bluebeam, browser and calls; time entries.",
  scripts: "C# on Pe's libraries and the whole Revit API, for anything no door covers.",
  families: "build a family from a cut sheet, capture an existing one, edit loaded types in bulk.",
  ducts: "lay out new ductwork that clears the building, heal broken joins, assign fans.",
  air: "pressure drop, required static and the airflow path of a fan's system.",
  rooms: "rooms and zones drawn from plans, takeoffs, load reports and loads, room airflow.",
  sizing: "match loads to placed units and check capacity against the cut sheet.",
  pods: "turn repeated work into a tool the person keeps, with a page and toolbar button.",
  jobs: "run a Pod's script on a clock or after a sync; see, run or stop them.",
  pages: "diagrams, explainers and live tools drawn beside the chat.",
  settings: "firm, project and personal standards Pe's tools read.",
  browser: "websites in the person's own signed-in browser, via pea browser.",
  mail: "the person's mail, calendar and Drive, by connector or open tab.",
  broken: "host status and logs, Revit's journal, every action's receipt, this build's source.",
  intent: "interview the person or explore rival designs, when they ask for that.",
};

const skillPrefix = "skill:@product/skills/";

const familySkills = (family: CapabilityFamily) =>
  bundledPeaSkills
    .map((skill) => skill.name)
    .filter((name) => capabilityFamilyOf(skillPrefix + name) === family);

export const capabilityMap = [
  `What you can do, one line per family. pe_find({family}) lists a family's doors; a [name] is its skill, read with pe_read ${skillPrefix}<name>.`,
  ...capabilityFamilyIds.map((family) => {
    const skills = familySkills(family);
    return `- ${family}: ${familyUnlocks[family]}${skills.length ? ` [${skills.join(", ")}]` : ""}`;
  }),
].join("\n");

export const toldFamilies: ReadonlySet<string> = new Set(
  [...capabilityMap.matchAll(/^- ([a-z-]+): /gm)].map(([, family]) => family),
);
