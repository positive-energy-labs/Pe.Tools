import { z } from "zod";
import { product as declare, type Cell } from "@pe/host-contracts/agent/product";
import { DUCT_UNIT_ROLES } from "../duct-inputs.ts";
import {
  fanCells,
  fanWrites as writes,
  putBackInput,
  type FansWorkSchema,
  type SubjectCell,
} from "../work-cells.neutral.ts";
export {
  fanWriteSegments,
  fanSubjectCells,
  type FanWriteCell,
  type FansWorkSchema,
} from "../work-cells.neutral.ts";
import {
  localField,
  listFields,
  picturePose,
  stageField,
  subjectSchema,
  targetSubject,
} from "@pe/host-contracts/agent/route";
import {
  schemaOf,
  stateCellSchema,
  type Domain,
  type DomainValue,
} from "@pe/host-contracts/agent/slots/sheet";
import { workWriteCommands } from "@pe/host-contracts/agent/write-intent";
import type { Immutable } from "@pe/host-contracts/agent/route-types";
import type { RouteStatePatch } from "@pe/host-contracts/agent/route-state";
import { elementSubjectRecord } from "../duct-inputs.ts";
import { lossSheetNative, product as ducts } from "../product.ts";
import { admissionPreflight } from "./admission.ts";
import { peaGuide } from "./pea/ducts-skill.ts";
import { contract } from "@pe/host-contracts/agent/handle";
import { statelessReadRequest, statelessReadResponse } from "@pe/host-contracts/agent/value";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { ductsDocumentSchema, ductSlotSourcesSchema } from "../system-work.ts";
import { subjectRefCodeSchema } from "@pe/host-contracts/agent/subject-ref";
import { settingTiersSchema } from "@pe/host-contracts/agent/tiered-setting";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { CALC_READ, CALC_DETAIL_READ, CALC_BREAKDOWN_READ } from "./fan-calc.ts";
import { ductsBaseSchema } from "../duct-inputs.ts";
import { catalogTableSchema } from "../duct-catalog.ts";
import { ductsFanCalcSchema } from "./fan-calc-data.ts";
import {
  ductsRosterRequestSchema,
  ductsRosterResponseSchema,
  ductsCalcRequestSchema,
  ductsCalcOverviewSchema,
  ductsCalcResponseSchema,
} from "./calc-read.ts";

const fansDesignSchema = z.lazy(
  (): z.ZodObject<FansWorkSchema["shape"] & typeof ductsDocumentSchema.shape> =>
    z.object({ ...product.work.schema.shape, ...ductsDocumentSchema.shape }),
);
const detail = ductsCalcResponseSchema.options;
export const openFanCalcSchema = z.object({
  overview: ductsCalcOverviewSchema,
  inputs: detail[4].nullable(),
  elements: detail[2].nullable(),
  legs: detail[1].nullable(),
  worstLegs: z.array(detail[1]),
  calcBreakdown: detail[3].nullable(),
});
export const fanCalcSchema = z.object({
  open: openFanCalcSchema.nullable(),
  opened: z.array(openFanCalcSchema).optional(),
  rows: ductsRosterResponseSchema.shape.rows,
  progress: z
    .object({ done: z.number(), total: z.number(), mark: z.string(), stopped: z.boolean() })
    .nullable(),
});
export const fansReadArgs = z.strictObject({
  target: documentKeySchema,
  fan: z.union([z.literal("all"), z.array(subjectRefCodeSchema)]),
  calcPath: z.string().default(""),
});
export const FAN_DETAIL_LIMIT = 8;
export const fanDetailLimitMessage = `Open up to ${FAN_DETAIL_LIMIT} fan ports at a time from the roster.`;
export const fansReadRequest = statelessReadRequest.extend({ args: fansReadArgs });

export const fansCalcData = fanCalcSchema.extend({
  calcView: z.object({
    blockers: detail[4].shape.blockers,
    tiers: z.record(z.enum(["taken", "accept", "preview"]), z.number()),
    taken: z.array(z.string()),
    inputs: detail[4].shape.inputs.nullable(),
    firm: detail[4].shape.firm.nullable(),
  }),
  design: fansDesignSchema,
  settings: z.record(z.string(), settingTiersSchema),
  fans: ductsRosterResponseSchema,
  rulings: z.object({
    note: z.string().optional(),
    roles: z.record(z.string(), z.enum(DUCT_UNIT_ROLES)),
  }),
  ductSystemsWork: ductsDocumentSchema,
  ductSystemsRevision: z.number().int().nonnegative(),
  fansWork: z.lazy((): FansWorkSchema => product.work.schema),
  calcSnapshot: z.union([
    nativeResponseSchema("ducts.snapshot.walk")
      .and(
        z.object({
          sourceVersion: z.string().optional(),
          slotSources: ductSlotSourcesSchema.optional(),
        }),
      )
      .refine(
        (snapshot) =>
          !snapshot.groups.some((group) => group.id === "sheet") &&
          !snapshot.nodes.some((node) => node.groupId === "sheet") &&
          !snapshot.segments.some((segment) => segment.groupId === "sheet"),
        "Retired calc group; capture this calculation again. Recording bytes were not changed.",
      ),
    z.object({ kind: z.literal("absent") }),
  ]),
  cells: z.array(stateCellSchema).default([]),
});
export const fansReadResponse = statelessReadResponse(fansCalcData);

const rosterReads = ["ducts.snapshot.roster", "revit.context.document-changes"] as const;
const pricingReads = [...rosterReads, "ducts.snapshot.walk", "ducts.tables"] as const;
export const overview = contract("fans.pressures", {
  input: ductsRosterRequestSchema.pick({ target: true }),
  data: ductsRosterResponseSchema,
  uses: pricingReads,
  keyedBy: { rows: { kind: "UniqueId", sub: "port" } },
});
export const calcDetail = contract(CALC_DETAIL_READ, {
  input: ductsCalcRequestSchema,
  data: ductsCalcResponseSchema,
  uses: pricingReads,
});
export const calcBreakdown = contract(CALC_BREAKDOWN_READ, {
  input: ductsCalcRequestSchema,
  data: ductsCalcResponseSchema.options[3],
  uses: pricingReads,
});
export const calc = contract(CALC_READ, {
  input: fansReadArgs,
  data: fansCalcData,
  uses: [...pricingReads, "revit.catalog.field-options"],
  keyedBy: {
    rows: { kind: "UniqueId", sub: "port" },
    "fans.rows": { kind: "UniqueId", sub: "port" },
  },
});

export const fanRoster = contract("fans.roster", {
  input: ductsRosterRequestSchema,
  data: ductsRosterResponseSchema,
  uses: rosterReads,
});
export const networkCalcs = contract("fans.network-calcs", {
  input: z.object({
    snapshot: nativeResponseSchema("ducts.snapshot.walk"),
    tables: nativeResponseSchema("ducts.tables"),
    catalogs: z.record(z.string(), catalogTableSchema),
    design: z.lazy(() => fansDesignSchema.unwrap().strict()),
    firm: ductsBaseSchema,
    revision: z.number(),
  }),
  data: z.array(ductsFanCalcSchema),
  uses: [],
});

const putBack = {
  native: ["ducts.put-back"],
  effect: "command",
  says: "Put back fan parameter values Pe wrote. Name each by its receipt and the wrote.uniqueId and wrote.parameterId from fans.written. A value someone changed since is refused: current holds what Revit has now, and nothing is written for it. A value on a type changes every fan of that type.",
  dirties: ["snapshot"],
  needs: "project-document",
  input: putBackInput,
  writes: { losses: [] },
} as const;
const fan = subjectSchema(Number.MAX_SAFE_INTEGER);
const fields = {
  ...picturePose,
  fan: targetSubject(fan),
  stage: stageField(["calc"]),
  ...listFields("input"),
  ...listFields("roster"),
  calcPath: localField(z.string(), "", "query"),
};
export const fansPanes = {
  roster: "calc-roster",
  inputs: "calc-inputs",
  picture: "calc-picture",
  ledger: "calc-ledger",
} as const;
const roster = ["calc", () => ({ fan: [], calcPath: "" })] as const;
export const product = declare({
  id: "fans",
  says: "Inspect fan paths, inputs and pressure requirements",
  work: {
    title: "Fans",
    schemaVersion: 2,
    subjectRecord: elementSubjectRecord,
  },
  homes: ducts.homes,
  cells: fanCells,
  commands: {
    "fans.written": {
      native: [],
      effect: "query",
      catalogEffect: "Read",
      says: "List the fan parameter values written to this document from this computer that can be put back, newest write per value. Receipts stay on the computer that wrote them, so another computer's writes are never listed. Stored loss results, connector drops, rulings and base-equipment assignments cannot be put back.",
      dirties: [],
      needs: "project-document",
      input: z.strictObject({}),
      writes: {},
    },
    ...workWriteCommands("fans", "fans.put-back", putBack, {
      derive: (work) => {
        const staged = (work as z.output<FansWorkSchema>).putBack.edit?.value;
        if (!staged) throw Error("No value is chosen: stage putBack.edit from fans.written first.");
        return staged;
      },
      preview: {
        key: "fans.plan-put-back",
        definition: {
          ...putBack,
          native: [],
          effect: "query",
          catalogEffect: "Read",
          dirties: [],
          writes: {},
          says: "Name the values the staged put-back would restore. Revit is not read or changed; fans.put-back checks each live value as it writes.",
        },
      },
    }),
  },
  sheetWrites: { route: "fans", writes, native: lossSheetNative },
  readings: {
    calc: {
      handle: calc,
      sources: ["losses", "settings", "catalogs"],
      load: { slow: "Pricing fan paths", freshBy: ["document-mark"] },
      says: "Read fans.calc for the Fans worksheet.",
    },
    roster: {
      handle: fanRoster,
      timelineRoute: "fans",
      sources: ["losses", "settings"],
      load: { slow: "Reading fan ports", freshBy: ["document-mark"] },
      says: "Use fans.roster with args {target, mark} to find a fan port by its mark.",
    },
    overview: {
      handle: overview,
      sources: ["losses", "settings", "catalogs"],
      load: { slow: "Pricing the fan roster", freshBy: ["document-mark"] },
      says: "Read fans.pressures for the required ESP and completeness of each fan port.",
    },
    calcDetail: {
      handle: calcDetail,
      sources: ["losses", "settings", "catalogs"],
      load: { slow: "Building fan detail", freshBy: ["document-mark"] },
      says: "Read fans.calc-detail for a pressure sheet.",
    },
    calcBreakdown: {
      handle: calcBreakdown,
      sources: ["losses", "settings", "catalogs"],
      load: { slow: "Building the fan worksheet", freshBy: ["document-mark"] },
    },
    networkCalcs: { handle: networkCalcs, sources: [] },
  },
  routes: {
    fans: {
      fields,
      subject: { field: "fan", read: roster, noun: "fan", pane: fansPanes.roster },
      core: [
        "calc",
        (page: { fan: Immutable<z.output<typeof fan>>; calcPath: string }) => ({
          fan: page.fan.kind === "all" ? "all" : page.fan.ids,
          calcPath: page.calcPath,
        }),
      ],
      reads: { roster },
    },
  },
  guide: peaGuide,
  preflights: [admissionPreflight((): FansWorkSchema => product.work.schema)],
});
type EditableValue<D extends Domain> = D extends {
  kind: "object";
  fields: infer F extends Readonly<Record<string, Domain>>;
}
  ? DomainValue<{ kind: "object"; fields: F }>
  : DomainValue<D>;
type EditShape = {
  [K in SubjectCell]: z.ZodOptional<
    ReturnType<
      typeof elementSubjectRecord<z.ZodType<EditableValue<(typeof fanCells)[K]["domain"]> | null>>
    >
  >;
};
function editShape(cells: typeof fanCells): EditShape;
function editShape(cells: Readonly<Record<string, Cell>>): z.ZodRawShape {
  return Object.fromEntries(
    Object.entries(cells).flatMap(([name, { per, domain }]) =>
      per === "subject"
        ? [
            [
              name,
              elementSubjectRecord(
                schemaOf(
                  domain.kind === "object" ? { kind: "object", fields: domain.fields } : domain,
                ).nullable(),
              ).optional(),
            ],
          ]
        : [],
    ),
  );
}
export const fansCalcEditsSchema = z.strictObject({
  ...editShape(fanCells),
  refs: z.record(z.string(), elementSubjectRecord(z.string().trim().min(1))).optional(),
});
export type FansCalcEdits = z.output<typeof fansCalcEditsSchema>;
export const fanEditPatches = ({ refs, ...edits }: FansCalcEdits): RouteStatePatch[] =>
  Object.entries(edits).flatMap(([field, rows]) =>
    Object.entries(rows ?? {}).map(([key, value]) =>
      value === null
        ? { path: [field, key] }
        : {
            path: [field, key, "edit"],
            value: { value, ...(refs?.[field]?.[key] && { ref: refs[field][key] }) },
          },
    ),
  );
