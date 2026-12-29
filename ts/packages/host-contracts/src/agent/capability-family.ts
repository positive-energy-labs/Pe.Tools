import { z } from "zod";

const familyKeys = {
  revit: [
    "op:instances.",
    "op:bridge.sessions.",
    "op:host.topology",
    "op:revit.context.document-session",
    "route:machine-controls",
  ],
  popups: ["op:instances.dialogs", "op:instances.answer"],
  models: ["op:instances.open", "op:instances.plan-open", "op:document.temporary."],
  sync: ["op:instances.save", "op:instances.close"],
  autodesk: ["op:project.home.", "op:revit.apply.parameters-service-cache."],
  look: [
    "op:revit.glance.",
    "op:revit.context.",
    "op:revit.catalog.project-",
    "op:revit.catalog.warnings",
    "op:revit.catalog.electrical-",
    "op:revit.detail.electrical-",
    "op:revit.detail.elements",
    "op:revit.detail.sheets",
    "op:revit.resolve.references",
    "op:pointers.",
    "route:captures.list",
    "skill:@product/skills/survey-revit-model",
  ],
  values: [
    "op:sheet.",
    "op:parameter-links.",
    "op:revit.apply.parameter-links.",
    "op:revit.catalog.parameter-",
    "op:revit.catalog.concept-evidence",
    "op:revit.catalog.schedules",
    "op:revit.detail.schedules",
    "op:revit.matrix.",
    "op:revit.resolve.unit-value",
    "op:schedule.",
    "op:data-table.",
    "route:parameter-values",
    "route:parameter-links",
    "route:schedules",
    "route:data-tables",
    "route:standards",
    "skill:@product/skills/edit-shared-work",
  ],
  decisions: ["op:decisions.", "op:findings.", "route:findings"],
  space: [
    "op:space.",
    "op:revit.detail.space-",
    "route:crossing",
    "skill:@product/skills/see-the-building",
  ],
  changes: [
    "op:document.sync.",
    "op:revit.context.document-changes",
    "route:change-picture",
    "route:captures",
    "route:versions",
  ],
  alternatives: ["op:alternatives.", "op:rehearsal.", "op:decision.compare", "route:compare"],
  day: ["op:revit.context.journal", "skill:@product/skills/what-happened-when"],
  scripts: ["op:scripting.", "skill:@product/skills/write-revit-csharp-script"],
  families: [
    "op:family.",
    "op:families.",
    "op:revit.apply.family.",
    "op:revit.catalog.loaded-families",
    "op:revit.resolve.family-instances",
    "route:families",
    "skill:@product/skills/build-revit-family",
    "skill:@product/skills/edit-loaded-families",
  ],
  ducts: [
    "op:ducts.",
    "op:mep.",
    "op:placement.",
    "route:duct-systems",
    "skill:@product/skills/place-mep-ducts",
  ],
  air: [
    "op:ducts.family-patch",
    "op:ducts.plan-assign-fan",
    "op:ducts.rehearse-assign-fan",
    "op:ducts.apply-assign-fan",
    "op:fans.",
    "route:fans",
    "route:duct-loss",
    "skill:@product/skills/calc-duct-pressure-drop",
  ],
  rooms: ["op:rooms.", "op:takeoffs.", "op:loads.", "op:rhvac.", "route:rooms", "route:takeoffs"],
  sizing: ["op:sizing.", "route:sizing", "skill:@product/skills/size-equipment"],
  pods: ["op:pod.", "route:pods", "route:blobs.put", "skill:@product/skills/build-pod"],
  jobs: [],
  pages: [
    "op:toolbar.",
    "op:host.shell.",
    "route:page",
    "route:home",
    "route:chat",
    "route:design-system",
    "route:reads.value",
    "skill:@product/skills/make-page",
    "skill:@product/skills/show-me",
  ],
  settings: ["op:settings.", "op:revit.catalog.field-options", "route:settings"],
  browser: [],
  mail: [],
  broken: [
    "op:host.status",
    "op:host.ops.",
    "op:logs.",
    "op:action.",
    "op:ops.",
    "op:work.",
    "route:ops",
  ],
  intent: ["skill:@product/skills/grill", "skill:@product/skills/muse"],
} as const satisfies Record<string, readonly string[]>;

export type CapabilityFamily = keyof typeof familyKeys;
export const capabilityFamilyIds = Object.keys(familyKeys) as [
  CapabilityFamily,
  ...CapabilityFamily[],
];
export const capabilityFamilySchema = z.enum(capabilityFamilyIds);

const familyRules = capabilityFamilyIds
  .flatMap((family) => familyKeys[family].map((prefix) => ({ prefix, family })))
  .sort((a, b) => b.prefix.length - a.prefix.length);

export const capabilityFamilyOf = (key: string): CapabilityFamily | undefined =>
  familyRules.find(({ prefix }) => key.startsWith(prefix))?.family;
