import { z } from "zod";
import { route } from "@pe/host-contracts/pe-api";
import {
  takeoffCaptureSchema,
  takeoffCaptureSummarySchema,
  takeoffSnapshotInput,
} from "./takeoffs.ts";
import { localOperations } from "./local-operations.ts";
import { contract } from "@pe/host-contracts/agent/handle";
import {
  cell,
  documentRecord,
  externalFile,
  machineFile,
  machineFileHandle,
  ownerBlob,
  product as define,
} from "@pe/host-contracts/agent/product";
import {
  localField,
  subjectSchema,
  targetField,
  targetSubject,
} from "@pe/host-contracts/agent/route";
import {
  subjectCode,
  subjectOf,
  subjectRefCodeSchema,
  uniqueIdSchema,
} from "@pe/host-contracts/agent/subject-ref";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { workWriteCommands } from "@pe/host-contracts/agent/write-intent";
import { stateCellSchema } from "@pe/host-contracts/agent/slots";
import {
  decisionDraftSchema,
  decisionKey,
  decisionSubjectSchema,
  citationSchema,
  inputsCheckSchema,
  readingValueSchema,
  sha256Schema,
  type Immutable,
  type ReadingName,
} from "@pe/host-contracts/agent";
import { workCommand } from "@pe/host-contracts/agent/command";
import { LOADS_CALCULATED } from "@pe/loads/contract/calculated-loads";
import { LOADS_REPORT, LOADS_SYSTEMS } from "@pe/loads/contract/imported-report";

const target = documentKeySchema;
const view = z
  .string()
  .refine((value) => value.length > 0 && !/^[+-]?\d+$/.test(value), "Choose a plan view.");
const region = subjectRefCodeSchema;
const xy = z.tuple([z.number(), z.number()]);
const ring = z.array(xy).min(3);
const amount = z.number().nonnegative();
const segmentKind = z.enum(["Wall", "Zone", "Closed", "Door", "Headed", "Cased"]);
const unreadable = z.array(z.object({ parameter: z.string(), reason: z.string() }));

export const regionCode = (uniqueId: string) =>
  subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse(uniqueId) });
export const regionId = (code: string) => String(subjectOf(subjectRefCodeSchema.parse(code)).key);

const plans = contract("rooms.plans", {
  input: z.object({ target }),
  data: z.object({
    trackedRegionIds: z.array(z.string()).nullable(),
    levels: z.array(
      z.object({
        name: z.string(),
        elevationFt: z.number(),
        views: z.array(z.object({ view, name: z.string(), type: z.string() })),
      }),
    ),
  }),
  uses: ["rooms.roster"],
});
const planIds = (roster: z.output<typeof plans.data>) =>
  roster.levels.flatMap((level) => level.views.map(({ view }) => view));
const regions = contract("rooms.regions", {
  input: z.object({ target, view: z.string(), rooms: z.array(region).optional() }),
  data: z.object({
    missing: z.string().nullable(),
    regions: z.array(
      z.object({
        subject: region,
        role: z.enum(["zone", "room", "held"]),
        zone: region.nullable(),
        name: z.string(),
        type: z.string(),
        ceilingFt: amount.nullable(),
        people: amount.nullable(),
        lightingW: amount.nullable(),
        equipSensible: amount.nullable(),
        equipLatent: amount.nullable(),
        ventilationCfm: amount.nullable(),
        sqft: z.number(),
        outer: ring,
        holes: z.array(ring),
        label: xy,
        runId: z.string(),
        reason: z.string().nullable(),
        touched: z.boolean(),
        locked: z.boolean(),
        stale: z.boolean(),
      }),
    ),
    unreadable,
    cells: z.array(stateCellSchema).default([]),
  }),
  uses: ["rooms.snapshot"],
  keyedBy: { regions: { kind: "UniqueId" } },
});
export const ROOMS_CFM = "rooms.cfm" satisfies ReadingName;
export const SUPPLY = {
  CFMSupplyActual: "actual",
  CFMSupplyCooling: "cooling",
  CFMSupplyHeating: "heating",
} as const;
const supply = z.enum(["CFMSupplyActual", "CFMSupplyCooling", "CFMSupplyHeating"]);
export const reportPart = z.strictObject({
  id: decisionSubjectSchema,
  label: z.string(),
  share: z.number().positive().max(1).optional(),
});
const saw = z.array(sha256Schema);
export const supplyDecision = ({ subject, name }: { subject: string; name: string }) => ({
  key: decisionKey({
    product: "rooms",
    cell: "supply-cfm",
    subject: decisionSubjectSchema.parse(subject),
  }),
  label: `Supply airflow for ${name}`,
});
const house = contract("rooms.house", {
  input: z.object({ target }),
  data: z.object({
    unread: z.array(z.object({ reason: z.string(), plans: z.array(z.string()) })),
    undecided: z.string().nullable(),
    report: z.object({
      fileName: z.string().nullable(),
      sha256: sha256Schema.nullable(),
      error: z.string().nullable(),
      contested: z.boolean(),
      saw,
      rooms: z.array(z.object({ id: decisionSubjectSchema, label: z.string() })),
    }),
    rooms: z.array(
      z.object({
        subject: region,
        name: z.string(),
        level: z.string(),
        view,
        zone: z.object({ subject: region, name: z.string() }).nullable(),
        area: z.number(),
        system: decisionSubjectSchema.nullable(),
        noSystem: z.string().nullable(),
        outer: ring,
        parts: z.array(reportPart),
        matchSaw: saw,
        offer: z.record(supply, z.number().nullable()).nullable(),
        blocked: z.string().nullable(),
        accepted: z.array(
          z.object({
            cfm: z.number(),
            by: z.string(),
            at: z.string(),
            sha256: sha256Schema,
            citations: z.array(citationSchema),
          }),
        ),
        inEffect: sha256Schema.nullable(),
        contested: z.boolean(),
        cfmSaw: saw,
        review: inputsCheckSchema.nullable(),
        keep: decisionDraftSchema.options[0]
          .pick({ basis: true, fingerprints: true, citations: true })
          .nullable(),
      }),
    ),
  }),
  uses: ["rooms.snapshot"],
});
export const REPORT_CHANGES = "rooms.report-changes" satisfies ReadingName;
const reportRoomChange = z.object({
  id: decisionSubjectSchema,
  label: z.string(),
  was: z.string(),
  kind: z.enum(["added", "removed", "changed"]),
  fields: z.array(
    z.object({ field: z.string(), recorded: readingValueSchema, current: readingValueSchema }),
  ),
});
export type ReportRoomChange = z.output<typeof reportRoomChange>;
const reportChanges = contract(REPORT_CHANGES, {
  input: z.object({ target }),
  data: z.object({
    fileName: z.string().nullable(),
    sha256: sha256Schema.nullable(),
    earlier: z.array(
      z.object({
        fileName: z.string(),
        sha256: sha256Schema,
        acceptedFor: z.array(decisionSubjectSchema),
        error: z.string().nullable(),
        changes: z.array(reportRoomChange),
      }),
    ),
  }),
  uses: [],
});
const loadsRow = z.object({
  id: z.string(),
  label: z.string(),
  values: z.record(z.string(), readingValueSchema),
});
const loadsSide = z.object({
  mark: z.string(),
  fileName: z.string(),
  error: z.string().nullable(),
  systems: z.array(loadsRow),
  building: z.record(z.string(), readingValueSchema),
});
const loads = contract("rooms.loads", {
  input: z.object({ target }),
  data: z.object({ imported: loadsSide.nullable(), calculated: loadsSide.nullable() }),
  uses: [],
});
const evidence = contract("rooms.evidence", {
  input: z.object({ target, view: z.string(), runId: z.string().optional() }),
  data: z.object({
    runId: z.string(),
    zones: z.array(
      z.object({
        zone: region,
        label: z.string(),
        rails: z.array(
          z.object({
            a: xy,
            b: xy,
            thicknessFt: z.number(),
            source: z.string(),
            category: z.string(),
          }),
        ),
        segments: z.array(z.object({ a: xy, b: xy, kind: segmentKind })),
        openings: z.array(z.object({ a: xy, b: xy, widthFt: z.number(), kind: segmentKind })),
        sqft: z.object({
          zone: z.number(),
          accepted: z.number(),
          held: z.number(),
          void: z.number(),
          excluded: z.number(),
        }),
      }),
    ),
  }),
  uses: ["rooms.trace"],
});
const planImage = contract("rooms.plan-image", {
  input: z.object({ target, view: z.string() }),
  data: z.object({
    raster: z
      .object({
        href: z.string(),
        registration: z.object({
          width: z.number(),
          height: z.number(),
          topLeft: xy,
          topRight: xy,
          bottomLeft: xy,
        }),
      })
      .nullable(),
    refusal: z.string().nullable(),
  }),
  uses: ["revit.context.view-image"],
});
const adoption = contract("takeoffs.adoption", {
  input: z.object({ target, views: z.array(z.string()) }),
  data: z.object({
    rows: z.array(
      z.object({
        key: z.string(),
        view,
        viewName: z.string(),
        elementId: z.number(),
        uniqueId: z.string(),
        loops: z.array(z.array(xy)),
        typeName: z.string(),
        sqft: z.number(),
        adopted: z.boolean(),
        checked: z.boolean(),
        name: z.string(),
        systemTag: z.string(),
        unreadable: z.string().nullable(),
      }),
    ),
    unreadable,
  }),
  uses: ["rooms.roster", "takeoffs.candidates", "takeoffs.snapshot"],
});
const captures = contract("takeoffs.captures", {
  input: z.object({ target, capture: z.string() }),
  data: z.object({
    captures: z.array(takeoffCaptureSummarySchema),
    saved: takeoffCaptureSchema.nullable(),
  }),
  uses: [],
});
const previous = { target, previousId: z.string().optional() };
const observations = contract("takeoffs.observations", {
  input: z.object({
    target: target.optional(),
    capture: z.string().optional(),
    text: z.boolean().optional(),
    saved: z.boolean().optional(),
    document: z.string().optional(),
  }),
  data: z.union([
    takeoffCaptureSchema.nullable(),
    z.object({ path: z.string(), text: z.string() }),
    z.array(takeoffCaptureSummarySchema),
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("empty"), target }),
      z.object({ kind: z.literal("reading"), ...previous }),
      z.object({ kind: z.literal("ready"), target, captureId: z.string() }),
      z.object({ kind: z.literal("failed"), ...previous, error: z.string() }),
    ]),
  ]),
  uses: [],
});

const room = subjectSchema(Number.MAX_SAFE_INTEGER);
const onPlan = (page: { view: string }) => ({ view: page.view });
const text = { kind: "text", shape: z.string() } as const;
const value = <S extends z.ZodType>(shape: S) => ({ kind: "value", shape }) as const;
const count = { kind: "number", min: 0 } as const;
const decision = <S extends z.ZodObject>(says: string, input: S) =>
  workCommand(
    "rooms",
    {
      says,
      input,
      needs: "project-document",
      effect: "command",
      catalogEffect: "SessionWrite",
      dirties: [],
      native: [],
      writes: {},
    } as const,
    { optional: true },
  );
const edit = { needs: "project-document", effect: "command", dirties: ["snapshot"] } as const;

export const ROOM_FIELDS = [
  "name",
  "type",
  "ceilingFt",
  "people",
  "lightingW",
  "equipSensible",
  "equipLatent",
  "ventilationCfm",
  "role",
] as const;
const writeRegion = z.object({
  uniqueId: z.string().min(1),
  name: z.string().optional(),
  type: z.string().optional(),
  ceilingFt: amount.optional(),
  people: amount.optional(),
  lightingW: amount.optional(),
  equipSensible: amount.optional(),
  equipLatent: amount.optional(),
  ventilationCfm: amount.optional(),
  role: z.enum(["room", "zone"]).optional(),
});
export function stagedRegions(doc: z.output<typeof roomsWork.schema>): {
  regions: z.output<typeof writeRegion>[];
} {
  const rows = new Map<string, Record<string, unknown>>();
  for (const name of ROOM_FIELDS)
    for (const [code, staged] of Object.entries(doc[name] ?? {})) {
      if (staged.edit?.value === undefined) continue;
      const uniqueId = regionId(code);
      rows.set(uniqueId, { ...rows.get(uniqueId), uniqueId, [name]: staged.edit.value });
    }
  return { regions: z.array(writeRegion).parse([...rows.values()]) };
}
const adoptItem = z.object({
  uniqueId: z.string().min(1),
  name: z.string(),
  systemTag: z.string(),
});
const flag = (label: string) =>
  ({ kind: "enum", shape: z.literal(true), choices: [{ value: true, label }] }) as const;

export const product = define({
  id: "rooms",
  says: "Partition a plan into zones and rooms, state each room's fields, and write them to the model.",
  homes: {
    regions: documentRecord(ownerBlob("regionRecord")),
    enclosure: documentRecord(ownerBlob("partitionEnclosure")),
    registry: documentRecord(ownerBlob("takeoffRegistry")),
    traces: machineFile(machineFileHandle("runTraces")),
    r10: externalFile(".r10"),
  },
  cells: {
    name: cell(text, "subject", { label: "Name" }),
    type: cell(text, "subject", { label: "Type" }),
    ceilingFt: cell({ ...count, unit: "ft" }, "subject", { label: "Ceiling height" }),
    people: cell(count, "subject", { label: "People" }),
    lightingW: cell({ ...count, unit: "W" }, "subject", { label: "Lighting" }),
    equipSensible: cell(count, "subject", { label: "Equipment sensible" }),
    equipLatent: cell(count, "subject", { label: "Equipment latent" }),
    ventilationCfm: cell({ ...count, unit: "CFM" }, "subject", { label: "Ventilation" }),
    role: cell(
      {
        kind: "enum",
        shape: z.enum(["room", "zone"]),
        choices: [
          { value: "room", label: "Room" },
          { value: "zone", label: "Zone" },
        ],
      },
      "subject",
      { label: "Role" },
    ),
    marks: cell(
      value(
        z.object({
          kind: z.enum(["merge", "reject", "wall", "split"]),
          view,
          polygon: ring,
          runId: z.string(),
          regions: z.array(region).optional(),
          note: z.string().optional(),
        }),
      ),
      "name",
    ),
    edits: cell(value(z.union([z.string(), z.number()])), "name", { label: "Room edits" }),
    adopt: cell(value(z.boolean()), "name", { label: "Adopt" }),
    adoptName: cell(text, "name", { label: "Region name" }),
    adoptSystemTag: cell(text, "name", { label: "System tag" }),
    decisions: cell(
      {
        kind: "enum",
        shape: z.enum(["accept", "dismiss"]),
        choices: [
          { value: "accept", label: "Accept" },
          { value: "dismiss", label: "Dismiss" },
        ],
      },
      "name",
      { label: "Flag decisions" },
    ),
    reviewFlags: cell(flag("Flagged"), "name", { label: "Review flags" }),
  },
  works: {
    rooms: [...ROOM_FIELDS, "marks"],
    takeoffs: ["edits", "adopt", "adoptName", "adoptSystemTag", "decisions", "reviewFlags"],
  },
  captures: { takeoff: takeoffCaptureSchema },
  readings: {
    plans: {
      handle: plans,
      sources: ["regions"],
      says: "rooms.plans lists each level's plan views.",
    },
    regions: {
      handle: regions,
      sources: ["regions"],
      says: "rooms.regions reads one plan's zones, rooms and held regions with their fields.",
    },
    house: {
      handle: house,
      sources: ["regions"],
      says: "rooms.house lists every room on every plan with its load report match, the report's airflow for it, and the CFM the team accepted. The report is one choice for the whole team, stored in the project folder; loads.report says how to choose it, with report.saw as saw. To withdraw an accepted CFM, use decisions.record: kind withdrawal, key { product: rooms, cell: supply-cfm, subject: the room }, saw its cfmSaw. When review is changed and the team keeps its CFM, record the same value again under that key in cfm, with everything in keep added to the decision.",
    },
    reportChanges: {
      handle: reportChanges,
      sources: [],
      says: "rooms.report-changes compares each earlier load report that an accepted CFM still rests on with the report now in use, room by report room: added, removed, renamed, and every field that differs. Accepting or keeping a room's CFM against the new report settles it. error means that earlier report could not be read, so its changes are unknown, not none.",
    },
    loads: {
      handle: loads,
      sources: [],
      says: "rooms.loads puts the engineer's imported system loads beside the ones Pe calculated. Show each side's mark with its numbers and never mix the two: calculated loads are not ACCA approved. calculated is null until a Manual J house is chosen for the project.",
    },
    evidence: { handle: evidence, sources: ["traces"], load: { alone: true } },
    planImage: {
      handle: planImage,
      sources: [],
      load: { alone: true, slow: "Exporting plan image", freshBy: ["document-mark"] },
    },
    adoption: {
      handle: adoption,
      sources: ["regions", "registry"],
      says: "takeoffs.adoption reads the designer regions of chosen plans with their staged adoption choices.",
    },
    captures: { handle: captures, sources: [] },
    observations: {
      handle: observations,
      sources: [],
      emits: "takeoff",
      load: {
        calls: { "takeoffs.saved": { saved: true }, "takeoffs.snapshot": { snapshot: true } },
      },
    },
  },
  http: {
    [observations.key]: {
      ...route("GET", "/takeoffs/observations", z.undefined(), observations.data, "gateway"),
      axes: observations.axes,
      admission: "public",
    },
  },
  files: {
    observation: { input: observations.input, output: observations.data },
    "takeoff-capture": {
      input: takeoffSnapshotInput,
      output: takeoffCaptureSchema,
      emits: "takeoff",
    },
  },
  local: localOperations,
  consumes: [LOADS_REPORT, LOADS_SYSTEMS, LOADS_CALCULATED],
  publishes: {
    [REPORT_CHANGES]: { fields: { change: {} } },
    [ROOMS_CFM]: {
      fields: {
        supply: { label: "supply airflow", unit: "cfm" },
        level: {},
        decision: {},
        contested: {},
        review: {},
        zone: {},
        area: { unit: "ft²" },
        system: {},
      },
    },
  },
  commands: {
    "rooms.match": {
      title: "Match a room to its row in the load report",
      finds: [
        "match rooms",
        "which report room is this",
        "link room to load calc",
        "room names do not match",
      ],
      ...decision(
        "Record which load report rooms one Pe room is. parts replaces the whole match; [] unmatches it. Several report rooms add up. When one report room is several Pe rooms, give each a share (0 to 1) that together make 1; nothing can be accepted until they do. saw is the room's matchSaw from rooms.house.",
        z.object({
          room: region,
          parts: z.array(reportPart.omit({ label: true })),
          saw,
        }),
      ),
    },
    "rooms.accept-cfm": {
      title: "Set a room's airflow to the load report's number",
      finds: [
        "accept cfm",
        "use the load calc airflow",
        "set room cfm",
        "room airflow",
        "match the report",
        "supply cfm",
      ],
      ...decision(
        "Set one room's supply CFM to the load report's number, as a recorded decision that stores the report beside it. use picks actual (the default), cooling or heating. report and cfm are the sha256 and number you saw in rooms.house, and saw is the room's cfmSaw; if any has changed, nothing is recorded. Heating is often larger than actual: say so before accepting.",
        z.object({
          room: region,
          use: supply.default("CFMSupplyActual"),
          report: sha256Schema,
          cfm: amount,
          saw,
        }),
      ),
    },
    ...workWriteCommands("rooms", "rooms.partition", {
      ...edit,
      title: "Split a plan into rooms",
      finds: [
        "divide into rooms",
        "find the rooms",
        "auto rooms",
        "room layout",
        "partition",
        "zones to rooms",
      ],
      says: "Partition every zone on a plan into rooms, keeping locked and matched rooms.",
      input: z.object({ view, rejected: z.array(ring).optional() }),
      native: ["takeoffs.record-replacements", "rooms.partition"],
      writes: { regions: [], traces: [] },
    }),
    ...workWriteCommands("rooms", "rooms.draw", {
      ...edit,
      title: "Draw a room on a plan",
      finds: ["draw a room", "add a room", "new room", "trace a room", "room boundary", "outline"],
      says: "Draw one locked room, or one zone, from loops on a plan.",
      input: z.object({
        view,
        loops: z.array(ring).min(1),
        name: z.string().optional(),
        role: z.enum(["room", "zone"]).optional(),
      }),
      native: ["takeoffs.record-replacements", "rooms.draw"],
      writes: { regions: [] },
    }),
    ...workWriteCommands("rooms", "rooms.merge", {
      ...edit,
      title: "Combine rooms into one",
      finds: ["merge rooms", "combine rooms", "join rooms", "one zone"],
      says: "Combine two or more touching rooms of one zone into one locked room.",
      input: z.object({ view, regions: z.array(region).min(2), name: z.string().optional() }),
      native: ["takeoffs.record-replacements", "rooms.merge"],
      writes: { regions: [] },
    }),
    ...workWriteCommands("takeoffs", "takeoffs.adopt", {
      ...edit,
      title: "Adopt drawn regions as rooms and zones",
      finds: [
        "adopt regions",
        "use the filled regions",
        "regions to rooms",
        "import zones from a view",
      ],
      says: "Adopt selected regions using the submitted names and system tags.",
      input: z.object({
        views: z.array(z.object({ view, items: z.array(adoptItem).min(1) })).min(1),
      }),
      native: ["takeoffs.record-replacements", "takeoffs.candidates", "takeoffs.adopt"],
      writes: { regions: [], registry: [], enclosure: [] },
    }),
    ...workWriteCommands("takeoffs", "takeoffs.partition", {
      ...edit,
      title: "Split an adopted zone into rooms",
      finds: ["split zone", "divide zone", "zone to rooms"],
      says: "Partition the selected adopted zone.",
      input: z.object({
        zoneRegion: z.number().int(),
        view,
        zoneName: z.string(),
        zoneUniqueId: z.string(),
        runId: z.string().optional(),
      }),
      native: ["takeoffs.record-replacements", "takeoffs.candidates", "takeoffs.partition"],
      writes: { regions: [], traces: [] },
    }),
    ...workWriteCommands("takeoffs", "takeoffs.sync", {
      ...edit,
      title: "Send rooms to the RHVAC load calc",
      finds: ["send rooms to rhvac", "update the load calc", "export rooms", "sync rooms"],
      says: "Insert eligible rooms, preserve system/link behavior, and update linked staged rooms in RHVAC.",
      input: z.object({
        path: z.string().min(1),
        zones: z.array(z.string()).default([]),
        captureId: z.string().min(1),
        fileVersion: z.string().min(1),
      }),
      native: [
        "takeoffs.record-replacements",
        "takeoffs.rhvac-links.preflight",
        "takeoffs.rhvac-links",
      ],
      writes: { regions: [], r10: ["edits"] },
    }),
  },
  sheetWrites: {
    route: "rooms",
    writes: { regions: ROOM_FIELDS },
    native: {
      plan: ["rooms.roster", "takeoffs.record-replacements"],
      apply: ["rooms.roster", "takeoffs.record-replacements", "rooms.write"],
    },
  },
  routes: {
    rooms: {
      fields: {
        view: targetField(z.string(), "", plans, planIds),
        room: targetSubject(room),
      },
      subject: {
        field: "room",
        noun: "room",
        pane: "roster",
        options: (data: z.output<typeof regions.data>) =>
          data.regions.map((row) => ({ id: row.subject, label: row.name })),
      },
      core: [
        "regions",
        (page: { view: string; room: Immutable<z.output<typeof room>> }) => ({
          view: page.view,
          ...(page.room.kind === "ids" ? { rooms: [...page.room.ids] } : {}),
        }),
      ],
      reads: {
        plans: "plans",
        house: "house",
        reportChanges: "reportChanges",
        loads: "loads",
        evidence: ["evidence", onPlan],
        planImage: ["planImage", onPlan],
      },
    },
    takeoffs: {
      fields: {
        views: targetField(z.array(z.string()), [], plans, planIds),
        capture: localField(z.string(), "", "query"),
      },
      core: ["adoption", (page: { views: readonly string[] }) => ({ views: [...page.views] })],
      reads: {
        plans: "plans",
        captures: ["captures", (page: { capture: string }) => ({ capture: page.capture })],
      },
    },
  },
  preflights: [],
});

export const roomsWork = product.tools.rooms.work;
export const takeoffsWork = product.tools.takeoffs.work;
