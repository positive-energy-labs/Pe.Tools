import { z } from "zod";
import { listSearchSchema } from "@pe/host-contracts/agent/list-search";
import { ductSystemWrites as writes } from "../work-cells.neutral.ts";
import { product as define, type ProductCommand } from "@pe/host-contracts/agent/product";
import {
  picturePose,
  localField,
  stageField,
  subjectSchema,
  targetField,
  targetSubject,
} from "@pe/host-contracts/agent/route";
import { DUCTS_CRITERIA_CELLS } from "../duct-inputs.ts";
import { fanRoster } from "../fans/product.ts";
import type { Many } from "@pe/host-contracts/agent/route-types";
import { subjectOf, type SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import { workIntent, workWriteCommands } from "@pe/host-contracts/agent/write-intent";
import { DUCT_SYSTEMS_ROUTE, ductSystemCells, type DuctsRouteDocument } from "../system-work.ts";
import { lossSheetNative, product as base } from "../product.ts";
import { fanScopeSchema, type FanScope } from "../fan-scope.neutral.ts";
import { DUCTS_SYSTEM_MAX, ROOMS_CFM } from "./ducts-read.ts";
import * as reads from "./contract.ts";

const system = subjectSchema(DUCTS_SYSTEM_MAX);
const fields = {
  ...picturePose,
  fan: targetField(fanScopeSchema.nullable(), null, fanRoster, (roster) =>
    roster.rows.map(({ uniqueId, portIndex }) => ({ uniqueId, portIndex })),
  ),
  system: targetSubject(system),
  stage: stageField(["network"]),
  systemSearch: localField(listSearchSchema, { v: 1, keywords: "", pills: [] }, "query"),
  systemSort: localField(z.enum(["", "name", "loss"]), "", "query"),
  treeSearch: localField(listSearchSchema, { v: 1, keywords: "", pills: [] }, "query"),
  treeSort: localField(z.enum(["", "name"]), "", "query"),
  rulingSearch: localField(listSearchSchema, { v: 1, keywords: "", pills: [] }, "query"),
  rulingSort: localField(z.enum(["", "name", "status"]), "", "query"),
};
const args = ({ fan, system }: { fan: FanScope | null; system: Many<SubjectRefCode> }) => ({
  system: system.kind === "all" ? [] : system.ids.map((id) => String(subjectOf(id).key)),
  fan: system.kind === "ids" && system.ids.length === 0 ? fan : null,
});

const action = <const N extends ProductCommand["native"], const E extends "query" | "command">(
  native: N,
  effect: E,
  says: string,
  dirties: ProductCommand["dirties"] = [],
) => ({
  native,
  effect,
  says,
  dirties,
  needs: "project-document" as const,
  input: z.strictObject({}),
  writes: {},
});
const walk = "ducts.snapshot.walk",
  roster = "ducts.snapshot.roster";
const { fittingResults, specificCoefficient, specificLoss } = base.homes;
const fittingHomes = { fittingResults, specificCoefficient, specificLoss };
const actions = {
  "ducts.refresh": {
    title: "Read the duct systems again",
    finds: ["refresh ducts", "reload ducts", "duct data is stale", "update duct readings"],
    ...action([], "query", "Read this document's duct snapshots and pricing inputs again.", [
      "snapshot",
    ]),
    catalogEffect: "Read",
  },
  "ducts.plan-heal": {
    title: "Plan duct repairs: caps, joins and gaps",
    finds: [
      "cap open ends",
      "open ends",
      "disconnected ducts",
      "gaps",
      "repair ducts",
      "fix ducts",
      "not connected",
      "connect these ducts",
      "dangling",
      "heal",
    ],
    ...action(
      [walk, roster],
      "query",
      "Plan and seal the staged groups' repairs: cap dangling ends, connect coincident same-size ends, and close same-size gaps up to 3 in. Show the plan before apply.",
    ),
  },
  "ducts.rehearse-heal": {
    title: "Try a duct repair, then roll back",
    finds: ["test the repair", "try capping", "dry run repair", "rehearse"],
    ...action(
      [walk, roster, "ducts.heal.preview"],
      "query",
      "Rehearse the repair and post-check in Revit, then roll back. Refuses workshared models. Apply still requires a plan.",
    ),
  },
  "ducts.apply-heal": {
    title: "Repair ducts: cap ends and close gaps",
    finds: [
      "cap open ends",
      "close gaps",
      "fix disconnected ducts",
      "repair ducts",
      "connect ducts",
      "open ends",
      "leaks",
      "dangling duct",
      "apply repair",
    ],
    ...action(
      [walk, roster, "ducts.heal"],
      "command",
      "Apply the approved repairs, one transaction per group. Items failing Pe's post-check are refused and rolled back. Read the snapshot again for rebuilt element ids.",
      ["snapshot"],
    ),
  },
  "ducts.plan-assign-fan": {
    title: "Plan making a unit the system's fan",
    finds: ["plan fan assignment", "which fan", "base equipment", "unit for this system"],
    ...action(
      [walk],
      "query",
      "Plan making the staged unit the system's base equipment. Show the sealed plan before apply.",
    ),
  },
  "ducts.rehearse-assign-fan": {
    title: "Try a fan assignment, then roll back",
    finds: ["test fan assignment", "try the fan", "dry run fan", "rehearse"],
    ...action(
      [walk, "ducts.assign-fan.preview"],
      "query",
      "Rehearse the fan assignment and read back, then roll back. Refuses workshared models, systems with base equipment, and equipment with no port of the system's classification. Apply still requires a plan.",
    ),
  },
  "ducts.apply-assign-fan": {
    title: "Make a unit the system's fan",
    finds: [
      "assign fan",
      "set base equipment",
      "which unit serves this system",
      "connect unit to system",
      "apply fan",
    ],
    ...action(
      [walk, "ducts.assign-fan"],
      "command",
      "Make the approved unit the system's base equipment. Read the snapshot again to confirm its role.",
      ["snapshot"],
    ),
  },
} as const satisfies Record<string, ProductCommand>;

const derive = (work: unknown): DuctsRouteDocument => product.work.schema.parse(work);
export const product = define({
  id: DUCT_SYSTEMS_ROUTE,
  toolName: "ducts",
  says:
    "Human and Pea edit shared Work at an expected revision. Duct pressure-drop Work, one shared cell per key; the fan-side cells (drops, flows, equipmentFlows, roles) are /fans Work. Design criteria are top-level cells, one per criterion and side (" +
    Object.entries(DUCTS_CRITERIA_CELLS)
      .map(([name, { domain }]) =>
        domain.kind === "enum" ? `${name} ${domain.choices.map((c) => c.label).join(" | ")}` : name,
      )
      .join(", ") +
    "), each served from staged Work first, then the project or firm setting, then the engine default. Design friction is a project and firm setting in Settings/ducts.json, never Work or written to Revit. assumptions: an issue id from ducts.snapshot holds a verdict (capped, connect, ignore), and a proximity:<...> finding id holds ignore (break that inferred join) or connect (confirm it, or join a near miss across air classifications anyway); a near-miss or stretched join is bridged by the route and final (a diagnostic, no verdict owed); only an anomalous join (reversed connector, part through its host, cross-class) leaves a result provisional until an author edits a verdict, and a suggested verdict never makes it final, so include the evidence for a suggested ruling in the note; flex-roughness:<flex type> (ft), fan-static:<equipment id> (in-wg) and component-drop:<family> (in-wg) hold overrides, never written to Revit. An ignore verdict (an open end left out, an inferred join objected to) and a unit role (fan or passive) are rulings the team shares as decisions in the project folder, never in the Revit model. ducts.pricing decisions carries what is recorded: who, when, why, and every open value when two people disagree (the later one prices). decisions.problem says why they cannot be read. Room airflow: { product: ducts, cell: room-terminals, subject: the room's id from ducts.room-terminals } holds [{ terminal, share }], the supply terminals that serve a room. Leave share out of every terminal for an equal split, or give each one a share that together make 1. Each terminal then takes its share of the airflow the team accepted in Rooms; an airflow typed in /fans still wins. Never put a CFM in it. ducts.pricing roomTerminals says what each recorded room gives, why one is blocked, and which need review because the load report changed. A staged verdict or role is a draft on this computer: it prices here and coworkers do not see it. Record it with decisions.record: key { product: ducts, cell: assumptions, ruling: the finding kind with : written as ., subject and pair: UniqueId:<id>#port:<connector> for each end } or { product: ducts, cell: roles, subject: the role's Work key }, value ignore, connect (a join: finding a person treats as joined; it counts in /fans only while its gap is at most 6 in and neither end has moved), fan or passive, and saw. Withdraw with decision.kind withdrawal. rules: a loss-rule key holds { table }, the ASHRAE table every instance of that fitting type is looked up under. ruleAssignments: a fitting family name no rule matches holds { rule }, the loss-rule key every fitting of that family is priced as (read before any rule's own match; stays in Pe, never written to Revit). catalogs: JSON.stringify([family, type]) (type \"\" = every type of the family) holds { table }, the manufacturer catalog table id; edited links beat the family TYPE Pe_Catalog parameter and stay in Work. The scene: subject is keyed by group id (the id from ducts.snapshot groups, g<lowest element id>), each cell holding the ordered element ids of that group's whole system as intended, end to end (outdoor intake or terminal through every element to the last equipment), including elements past a break; list every element in order, short stubs and transitions too, and never stop at the last connected element: the route draws breaks and omissions, so leave nothing out to avoid a gap. The instance parameter that names equipment for people is a project and firm setting, setting.ducts.parameters.label, never Work; ducts.snapshot slots.label says which one is read, and equipment with no value in it is named by Mark, then Type Mark. workingPhase is one cell naming the phase the network is read in: suggest or edit the phase (a name in ducts.snapshot phases.order) that the snapshot's phases.views census shows in most views; the route leaves out every element that does not exist in it and warns out-of-phase where one touches the network. Fan inputs (flows, terminalDrops, componentDrops, equipmentFlows, roles) belong to /fans; edit them only there. /duct-systems owns rules, kinds, criteria, design friction and network rulings. A claim on an element, with its verdict, is a finding (findings.say), not ducts Work. Either author may edit rules, catalogs, the subject and the working phase; a /fans sheet.plan previews fitting coefficients for rules named in writeIntent.cells. The whole plan refuses unless the table for each named rule used by those fitting writes is saved in the model. Save the tables on /duct-systems first. A /fans sheet.apply writes the planned coefficients to elements only. Rule tables stay staged through it. A /duct-systems sheet.plan and sheet.apply (pass this route's Work handle) store every staged rule table and write no element.",
  work: {
    title: "Ducts",
    schemaVersion: 4,
    retired: ["ducts"],
    finds: [
      "duct",
      "duct-systems",
      "pressure drop",
      "pdrop",
      "static pressure",
      "esp",
      "fan",
      "system",
      "sa 19",
      "run",
      "ready",
      "open ends",
      "equipment tag",
    ],
  },
  homes: {
    settings: base.homes.settings,
    catalogs: base.homes.catalogs,
    losses: base.homes.losses,
    ...fittingHomes,
  },
  cells: ductSystemCells,
  sheetWrites: {
    route: "duct-systems",
    writes: { ...writes, fittingResults: [], specificCoefficient: [], specificLoss: [] },
    native: lossSheetNative,
  },
  consumes: [ROOMS_CFM],
  readings: {
    overview: {
      handle: reads.overview,
      sources: ["settings", "losses"],
      load: { freshBy: ["document-mark"] },
    },
    roster: {
      handle: reads.roster,
      sources: ["settings", "losses"],
      load: { freshBy: ["document-mark"] },
    },
    roomTerminals: {
      handle: reads.roomTerminals,
      sources: ["settings", "losses"],
      load: { freshBy: ["document-mark"], slow: "Finding the terminals in each room" },
      says: "ducts.room-terminals proposes which supply terminals serve each room, from the terminals inside each room's outline on its level. It lists rooms with no recorded terminals, and unplaced names the terminals it could not give to one room.",
    },
    network: {
      handle: reads.network,
      sources: ["settings", "losses"],
      load: { alone: true, freshBy: ["document-mark"], slow: "Walking the opened systems" },
    },
    pricing: {
      handle: reads.pricing,
      sources: ["settings", "catalogs", "losses"],
      load: { alone: true, freshBy: ["document-mark"], slow: "Pricing the opened systems" },
    },
  },
  commands: {
    "ducts.refresh": actions["ducts.refresh"],
    ...workWriteCommands(DUCT_SYSTEMS_ROUTE, "ducts.apply-heal", actions["ducts.apply-heal"], {
      derive,
      preview: { key: "ducts.plan-heal", definition: actions["ducts.plan-heal"] },
    }),
    ...workIntent(DUCT_SYSTEMS_ROUTE, "ducts.rehearse-heal", actions["ducts.rehearse-heal"], {
      derive,
    }),
    ...workIntent(
      DUCT_SYSTEMS_ROUTE,
      "ducts.rehearse-assign-fan",
      actions["ducts.rehearse-assign-fan"],
      { derive },
    ),
    ...workWriteCommands(
      DUCT_SYSTEMS_ROUTE,
      "ducts.apply-assign-fan",
      actions["ducts.apply-assign-fan"],
      {
        derive,
        preview: {
          key: "ducts.plan-assign-fan",
          definition: actions["ducts.plan-assign-fan"],
        },
      },
    ),
  },
  routes: {
    [DUCT_SYSTEMS_ROUTE]: {
      captureSubject: "system",
      fields,
      subject: { field: "system", noun: "system", pane: "e-systems", read: "overview" },
      reads: { roster: "overview", network: ["network", args], roomTerminals: "roomTerminals" },
      core: ["pricing", args],
    },
  },
  preflights: [],
});

export const ductSystemsWork = product.work;
