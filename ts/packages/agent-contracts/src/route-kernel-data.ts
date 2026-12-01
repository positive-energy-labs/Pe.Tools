import { z } from "zod";
import { sheetSlotDataSchema } from "./slots/sheet.ts";
import { pictureSlotDataSchema } from "./slots/picture.ts";

export type Immutable<T> = T extends string | number | boolean | bigint | symbol | null | undefined
  ? T
  : T extends (...args: never[]) => unknown
    ? T
    : T extends object
      ? { readonly [K in keyof T]: Immutable<T[K]> }
      : T;

// ADR 0029 §7 keeps Zod in the contract kernel until the schema wave. Named
// schema/codec bindings preserve refinements which JSON Schema cannot express.
const ref = z.string().min(1);
const refs = z.array(ref);
// Initial bytes are opaque until the referenced field schema decodes them. Do not
// recursively expand Zod's JSON union through every generic route field during emit.
const initial: z.ZodType<unknown> = z.json();
const policy = {
  share: z.boolean(),
  agent: z.enum(["read", "set", "none"]),
};
const scalar = {
  schema: ref,
  codec: ref,
  initial: initial.optional(),
  ...policy,
  /** The document a Place is on owns the value: it resets when the Place moves (its `target`). */
  document: z.literal(true).optional(),
  /** Its link spelling, from its declared schema, when it declares no codec of its own: the host
   *  reads a Pod's links by it, as the page does (`spellingOf`). */
  link: z.enum(["text", "number", "boolean", "json"]).optional(),
};
export const routeFieldJsonSchema = z.discriminatedUnion("role", [
  z.strictObject({
    role: z.literal("subject"),
    ...scalar,
    cardinality: z.enum(["one", "many"]),
    picker: z.strictObject({ reading: ref, options: ref }),
  }),
  z.strictObject({
    role: z.literal("selection"),
    kinds: refs,
    allowAll: z.literal(true).optional(),
  }),
  z.strictObject({
    role: z.enum(["pose", "stage", "query", "draft", "device", "transient"]),
    ...scalar,
  }),
]);

const dependencies = z.strictObject({ page: refs, work: refs, readings: refs });
const readingPolicy = {
  deps: dependencies,
  demand: z.enum(["subject", "visible", "explicit"]),
  retain: z.strictObject({
    evidence: z.enum(["scope", "session"]),
    resource: z.enum(["visible", "scope"]),
  }),
  refresh: z.enum(["explicit", "dependencies"]),
};
export const geometryDemandSchema = z.discriminatedUnion("representation", [
  z.strictObject({ representation: z.literal("overview"), entry: ref }),
  z.strictObject({
    representation: z.literal("detailed"),
    entry: ref,
    overview: ref,
    trigger: z.literal("explicit"),
    reachFt: z.number().min(5),
  }),
]);
// Detail demand/refresh are coupled at the outer reading, not advisory nested flags.
const useReading = { kind: z.literal("use"), entry: ref, args: ref.optional(), ...readingPolicy };
export const routeReadingJsonSchema = z.union([
  z.strictObject({ kind: z.literal("work"), route: ref, output: ref, ...readingPolicy }),
  z.strictObject({ ...useReading, geometry: geometryDemandSchema.options[0].optional() }),
  z.strictObject({
    ...useReading,
    demand: z.literal("explicit"),
    refresh: z.literal("explicit"),
    geometry: geometryDemandSchema.options[1],
  }),
  z.strictObject({ kind: z.literal("derive"), output: ref, derive: ref, ...readingPolicy }),
  z.strictObject({
    kind: z.enum(["worker", "port", "feed"]),
    entry: ref,
    adapter: ref,
    ...readingPolicy,
  }),
]);
// Effects and field gates belong to discovery. The body protocol below retains executable
// verb signatures; RouteGraphWire projects one neutral verb shape for readers.
export const verbEffectSchema = z.enum([
  "Read",
  "TransactRead",
  "SessionWrite",
  "WorkWrite",
  "ModelWrite",
]);
/** A gate's condition once SH-S3 wires it into `layout`: the subject, or one page field at one value. */
export const gateWhenSchema = z.union([
  z.literal("subject"),
  z.strictObject({ field: ref, value: z.string() }),
]);
export type GateWhen = z.output<typeof gateWhenSchema>;
const verb = {
  input: ref,
  label: z.string(),
  effect: verbEffectSchema.optional(),
  review: z.enum(["none", "shown"]),
  deps: dependencies,
  captures: refs,
  ready: ref.optional(),
  present: ref.optional(),
  chord: ref.optional(),
};
export const routeVerbJsonSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("local"),
    ...verb,
    review: z.literal("none"),
    entry: ref,
    intent: ref,
  }),
  z.strictObject({
    kind: z.literal("work"),
    ...verb,
    patches: ref,
    describe: ref.optional(),
    /** A declared `kind:"work"` reading: write through that owner's current handle. */
    target: ref.optional(),
  }),
  z.strictObject({ kind: z.literal("page"), ...verb, patch: ref, fields: refs }),
  z.strictObject({
    kind: z.literal("command"),
    ...verb,
    entry: ref,
    intent: ref,
    lands: ref.optional(),
  }),
  z.strictObject({
    kind: z.literal("query"),
    ...verb,
    entry: ref,
    /** Required when multiple declared readings use the same entry. */
    reading: ref.optional(),
    args: ref,
    cancellation: z.literal("scope"),
    lands: ref.optional(),
  }),
]);
const placement = z.union([refs, z.strictObject({ choose: ref, allowed: refs, row: ref })]);
const paneArrangement = z.object({
  column: z.enum(["start", "main", "end"]).optional(),
  width: z.number().positive().optional(),
  minWidth: z.number().positive().optional(),
  maxWidth: z.number().positive().optional(),
  height: z.number().positive().optional(),
  fold: z.string().optional(),
  when: gateWhenSchema.optional(),
});
export type PaneArrangement = Readonly<z.infer<typeof paneArrangement>>;

const pane = z.strictObject({
  ...paneArrangement.shape,
  label: z.string(),
  purpose: z.string(),
  draws: refs,
  verbs: placement,
  body: ref.optional(),
  history: z.strictObject({ receipts: ref.optional() }).optional(),
});
/** Shape decoding only. A owns semantic reference/slot linking and atomic admission.
 * All references are local table keys, except catalog entry ids and contract refs.
 * No function, schema instance, implicit codec, or inferred catalog axis is data. */
export const RouteGraphJson = z.strictObject({
  version: z.literal(1),
  capabilities: z
    .array(z.enum(["work", "geometry", "native-write", "local"]))
    .refine(
      (groups) => new Set(groups).size === groups.length,
      "Capability groups must be distinct",
    ),
  key: ref,
  local: z.record(ref, z.strictObject({ input: ref, output: ref })).optional(),
  address: z.string().startsWith("/"),
  name: z.string(),
  directory: z.strictObject({
    group: z.string(),
    summary: z.string(),
    label: z.string(),
    icon: z.string(),
    exposure: z.enum(["Main", "Preview", "Archive"]),
    surfaces: z.strictObject({
      web: z.enum(["full", "compact"]).or(z.literal(false)),
      pwa: z.enum(["full", "compact"]).or(z.literal(false)),
      tray: z.enum(["full", "compact"]).or(z.literal(false)),
    }),
    aliases: refs,
    runtimeNeed: z.string(),
    listed: z.boolean(),
    satellites: z.array(z.strictObject({ to: z.string(), label: z.string() })),
    resume: z.literal("document").optional(),
  }),
  fields: z.record(ref, routeFieldJsonSchema),
  subject: z
    .strictObject({
      field: ref,
      noun: z.string(),
      roster: ref,
      detail: ref,
      pane: ref,
      show: ref.optional(),
    })
    .optional(),
  subjectText: ref.optional(),
  /** Neutral schema for route-owned history metadata. */
  historyDetail: ref.optional(),
  work: z
    .strictObject({
      schema: ref,
      route: ref,
      version: z.number().int().positive(),
      adopt: ref.optional(),
    })
    .optional(),
  readings: z.record(ref, routeReadingJsonSchema),
  /** ADR 0035 rule 3: the sheet slot's bindings; `sheet.plan` derives Revit writes from them. */
  sheet: sheetSlotDataSchema.optional(),
  /** ADR 0035 rules 1 and 2: the picture slot's scope and mark kinds; the kernel draws it. */
  picture: pictureSlotDataSchema.optional(),
  /** ADR 0035 rule 8: the reading whose data is the Goal; the kernel draws its unresolved list first. */
  goal: ref.optional(),
  verbs: z.record(ref, routeVerbJsonSchema),
  /** Verb ids on the band, the first primary. A verb is on the band or in exactly one pane. */
  band: refs.optional(),
  panes: z.record(ref, pane),
  stages: z.record(ref, z.strictObject({ word: z.string(), panes: refs, verbs: refs })),
  stageOrder: refs,
  predicates: z.record(ref, ref),
  transition: ref.optional(),
  /** Evidence projection for transition; omitted means no evidence dependencies. */
  transitionDeps: dependencies.optional(),
  cells: z.record(
    ref,
    z.strictObject({
      segment: ref.nullable(),
      key: ref.optional(),
      value: ref,
      groupOf: ref,
      show: ref.optional(),
      label: ref.optional(),
      focus: ref.optional(),
      admit: ref.optional(),
      deps: dependencies,
    }),
  ),
  workFields: z.record(ref, z.strictObject({ label: z.string(), internal: z.boolean() })),
  seeds: z.record(ref, z.strictObject({ title: z.string(), load: ref })),
  needs: z.enum(["nothing", "session", "document", "project", "family"]),
  optionalTarget: z.enum(["session", "document"]).optional(),
  workSubject: ref.optional(),
  capture: ref.optional(),
  resetOnTarget: refs,
  refresh: ref.optional(),
  observe: refs,
});
export type RouteGraphJson = Immutable<z.output<typeof RouteGraphJson>>;
/** Discovery is a projection, not the executable body protocol. Body kinds remain in
 * RouteGraphJson until their execution owners retire those signatures. */
export const RouteGraphWire = RouteGraphJson.omit({
  stages: true,
  stageOrder: true,
  predicates: true,
}).extend({
  verbs: z.record(
    ref,
    z.strictObject({
      entry: ref,
      label: z.string(),
      effect: verbEffectSchema,
      review: z.enum(["none", "shown"]),
    }),
  ),
  band: refs,
});
export type RouteGraphWire = Immutable<z.output<typeof RouteGraphWire>>;
/** Page and Work ownership do not depend on discovery or body verb protocols. */
export type RouteStateGraph = Pick<RouteGraphJson, "fields" | "work">;
/** Keep gate linking neutral: a Pod declaration must not pull in the executable catalog. */
export function linkRouteGates(
  data: Pick<RouteGraphWire, "key" | "version" | "fields" | "subject" | "panes">,
  schemas: Readonly<Record<string, z.ZodType>>,
): RouteDiagnostic[] {
  const errors: RouteDiagnostic[] = [];
  const fail = (path: string, reference: string, expected: string, message: string) =>
    errors.push({
      path,
      reference,
      expected,
      message,
      namespace: data.key,
      version: data.version,
      source: null,
      code: "reference",
    });
  for (const [id, { when }] of Object.entries(data.panes)) {
    if (!when) continue;
    const field = when === "subject" ? undefined : data.fields[when.field];
    const schema = field && "schema" in field ? schemas[field.schema] : undefined;
    if (when === "subject" ? !data.subject : !schema?.safeParse(when.value).success)
      fail(
        `panes.${id}.when`,
        when === "subject" ? "subject" : when.field,
        "declared field value",
        "Gate must name a declared subject or an accepted field value",
      );
  }
  return errors;
}
export type FieldJson = RouteGraphJson["fields"][string];
export type ReadingDependencies = RouteGraphJson["readings"][string]["deps"];

/** A linker reports the declaration slot, never just a registry lookup failure. */
export interface RouteDiagnostic {
  readonly path: string;
  readonly reference: string;
  readonly namespace: string;
  readonly version: number;
  readonly expected: string;
  readonly source: { readonly module: string; readonly export: string } | null;
  readonly code:
    | "missing"
    | "extra"
    | "kind"
    | "schema"
    | "reference"
    | "cycle"
    | "identity"
    | "policy";
  readonly message: string;
}
