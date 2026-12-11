import { z } from "zod";
import {
  SETTING_TIERS,
  serveSetting,
  type SettingTier,
  type SettingTierRead,
} from "../tiered-setting.ts";
import type { ValueSource } from "../work-value.ts";
import { authorSchema, type Author } from "../author.ts";
import { canonicalRouteInput } from "../route-doc.ts";
import type { native } from "../handle.ts";
import type { OpRequestOf } from "../../operation-types.ts";
type OptionsRequest = OpRequestOf<"revit.catalog.field-options">;
export type OptionsDomain = {
  kind: "options";
  handle: ReturnType<typeof native<"revit.catalog.field-options">>;
  input: OptionsRequest | ((read: unknown) => OptionsRequest);
  persist: "value" | "label";
  mode: "constraint" | "suggestion";
};

export type NumberDomain = {
  kind: "number";
  unit?: string;
  min?: number;
  exclusiveMin?: number;
  max?: number;
  digits?: number;
};
export type EnumChoice = { value: unknown; label: string; description?: string; disabled?: string };
export type Domain =
  | NumberDomain
  | { kind: "text"; shape: z.ZodType<string | null> }
  | { kind: "value"; shape: z.ZodType }
  | {
      kind: "enum";
      shape: z.ZodType;
      choices:
        | readonly [EnumChoice, ...EnumChoice[]]
        | ((read: any, row?: string) => readonly EnumChoice[]);
    }
  | OptionsDomain
  | { kind: "object"; fields: Readonly<Record<string, Domain>>; metadata?: z.ZodRawShape };
/** Where the sheet reads and writes one cell. A product declaration derives it from the home the cell lands in. */
export type Placement = z.output<typeof placementSchema>;

export type DomainValue<D extends Domain> = D extends NumberDomain
  ? number
  : D extends { shape: z.ZodType<infer V> }
    ? V
    : D extends { kind: "options" }
      ? string
      : D extends { kind: "object"; fields: infer F extends Record<string, Domain> }
        ? { [K in keyof F]: DomainValue<F[K]> } & (D extends {
            metadata: infer M extends z.ZodRawShape;
          }
            ? z.output<z.ZodObject<M>>
            : unknown)
        : never;
/** Decode is independent of the choices a current read happens to offer. */
export function schemaOf<const D extends Domain>(domain: D): z.ZodType<DomainValue<D>>;
export function schemaOf(domain: Domain): z.ZodType {
  switch (domain.kind) {
    case "number": {
      let schema = z.number();
      if (domain.min !== undefined) schema = schema.min(domain.min);
      if (domain.exclusiveMin !== undefined) schema = schema.gt(domain.exclusiveMin);
      if (domain.max !== undefined) schema = schema.max(domain.max);
      return schema;
    }
    case "text":
    case "value":
    case "enum":
      return domain.shape;
    case "options":
      return z.string().min(1);
    case "object":
      return z.strictObject({
        ...Object.fromEntries(
          Object.entries(domain.fields).map(([key, field]) => [key, schemaOf(field)]),
        ),
        ...domain.metadata,
      });
  }
}

/*
 * The sheet slot (ADR 0035 rules 1 and 3; ADR 0030 rules 4, 6 and 8). A route fills it with data:
 * bindings keyed by cell name. The kernel draws one StateCell per binding per row, stages through
 * the one Work write path, and reaches Revit through one plan/apply pair (`SHEET_COMMANDS`).
 * Value domains derive decoding; homes declare where an edit belongs.
 */

export type BindingPer = "subject" | "route";

/** A layer under Work for one row: what the model, the store, a home tier or a default holds, and from where. */
export interface CellLayer {
  readonly value: unknown;
  /** A host-resolved layer can contain Work from its evaluation, even after the live cell moved. */
  readonly source?: CellSource;
  /** Which file, store key or version the value came from (the firm line: version and file). */
  readonly ref?: string;
  readonly freshness?: StateCell["freshness"];
  /** This row's unit when the read knows it (a resolved criterion's `units`); else the binding's. */
  readonly unit?: string;
  /** The row cannot be staged now, and why (a unit with no flow parameter): the cell draws locked. */
  readonly refusal?: string;
  /** What the read says about this row beside its value (a model/walk flow conflict). */
  readonly note?: string;
  /**
   * Receipt evidence: true when the live value is not what Pe last wrote there, false when the read
   * checked and it is. Absent is no evidence, which `stateCells` reports as `"unknown"`.
   */
  readonly drift?: boolean;
  /** With `source: "work"`: who staged the Work this layer evaluated, when the read carries it. */
  readonly by?: Author;
}

/**
 * How the kernel reads and draws a binding beyond Work. The data fields reach the projection; the
 * functions read the route's core read (`R`) and stay web side.
 */
export interface BindingDraw<R = any> {
  readonly label?: string;
  readonly default?: unknown;
  /** The binding's own rows, apart from the route subject (equipment units, criteria, slot names). */
  readonly rows?: (read: R) => readonly string[];
  readonly rowLabel?: (read: R, row: string) => string;
  readonly model?: (read: R, row: string | undefined) => CellLayer | null | undefined;
}

export type SheetBinding = BindingDraw & {
  readonly domain: Domain;
  readonly per: BindingPer;
  readonly home: Placement;
};
export const settingLayer = (
  b: Pick<SheetBinding, "home" | "domain" | "default">,
  tiers?: readonly SettingTierRead[],
) => {
  if (b.home.at !== "setting") return null;
  const served = serveSetting(tiers, b.home.tiers, b.home.path, schemaOf(b.domain), b.default);
  return { value: served.value, source: served.tier, ref: served.ref, note: served.note };
};
/** The declaration: bindings by cell name. Rows are the route subject; the kernel supplies them. */
export interface SheetSlot<
  B extends Readonly<Record<string, SheetBinding>> = Readonly<Record<string, SheetBinding>>,
> {
  readonly bindings: B;
  /** Work holds an ADR 0030 draft cell (`{ edit: { value, by, at } }`) at every address; absent, a raw value. */
  readonly draft?: true;
  /**
   * Read-only provenance this sheet's answer depends on: one line, and a link that opens the other
   * route on it when that provenance is another route's Work (absent for a layer the host refuses,
   * such as the firm layer with no shared root). A sheet reads across routes; it stages only its own Work.
   */
  readonly from?: (
    read: any,
    search: Readonly<Record<string, unknown>>,
  ) => { readonly says: string; readonly href?: string } | null;
  /** What the sheet says instead of its cells when its read has nothing for it, with the exit (house law 9). */
  readonly empty?: (read: any) => string | null;
  /**
   * What the sheet's Work stages that no cell shows (an edit at an address the bindings do not draw):
   * one line above the cells, so the route's save never writes more than a person can read here.
   */
  readonly note?: (read: any) => string | null;
}

/** The cell's address: a binding name, and the row for a per-subject binding (a SubjectRef code, or the binding's own row key). */
export interface CellAddress {
  readonly binding: string;
  readonly row?: string;
}

/**
 * Where the drawn value came from: Work, model-store receipts, the model, a home tier or default.
 * `user`, `project` and `firm` name the home that served it; a home that was not
 * found is never a source.
 */
export type CellSource = "work" | "model-store" | SettingTier | "default" | "model";
export const cellSource = (source: ValueSource): CellSource =>
  source === "Work" || source === "run" ? "work" : source;
export const espWord = (complete: boolean | null | undefined) =>
  complete ? "computed" : complete === false ? "partial" : "not computed";

/** Every value Pea can touch (ADR 0030 rule 8): current, model (struck), pending author, drift, freshness, source. */
export interface StateCell<V = unknown> extends CellAddress {
  readonly home: Placement;
  readonly value: V | null;
  /** What Revit or the store holds now; shown struck when it disagrees with `value`. */
  readonly model: V | null;
  readonly pending: {
    readonly by: "human" | "pea";
    readonly value: V;
    readonly at: string | null;
  } | null;
  readonly drift: boolean;
  readonly freshness: "fresh" | "stale" | "unverified" | "never";
  readonly source: CellSource;
}

/**
 * The one plan/apply pair every sheet reaches Revit through (ADR 0030 rule 4): `plan` is a Read
 * with an empty footprint that returns the seal; `apply` is the ModelWrite that takes it. The
 * linker rule holds: a ModelWrite binds a plan whose effect is Read or TransactRead.
 */
export const SHEET_COMMANDS = { plan: "sheet.plan", apply: "sheet.apply" } as const;

/** Schema-backed domains travel as JSON Schema; callbacks and read bodies stay local. */
export type DomainData =
  | NumberDomain
  | { kind: "enum" | "text" | "value"; shape: Record<string, unknown> }
  | {
      kind: "options";
      handle: "revit.catalog.field-options";
      input?: Record<string, unknown>;
      persist: "value" | "label";
      mode: "constraint" | "suggestion";
    }
  | { kind: "object"; fields: Record<string, DomainData> };
export const domainDataSchema: z.ZodType<DomainData> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("number"),
      unit: z.string().optional(),
      min: z.number().optional(),
      exclusiveMin: z.number().optional(),
      max: z.number().optional(),
      digits: z.number().int().nonnegative().optional(),
    }),
    z.strictObject({ kind: z.literal("enum"), shape: z.record(z.string(), z.unknown()) }),
    z.strictObject({ kind: z.literal("text"), shape: z.record(z.string(), z.unknown()) }),
    z.strictObject({ kind: z.literal("value"), shape: z.record(z.string(), z.unknown()) }),
    z.strictObject({
      kind: z.literal("options"),
      handle: z.literal("revit.catalog.field-options"),
      input: z.record(z.string(), z.unknown()).optional(),
      persist: z.enum(["value", "label"]),
      mode: z.enum(["constraint", "suggestion"]),
    }),
    z.strictObject({ kind: z.literal("object"), fields: z.record(z.string(), domainDataSchema) }),
  ]),
);
export const placementSchema = z.discriminatedUnion("at", [
  z.strictObject({ at: z.literal("parameter"), parameter: z.string().min(1) }),
  z.strictObject({ at: z.literal("store"), store: z.string().min(1) }),
  z.strictObject({ at: z.literal("local") }),
  z.strictObject({
    at: z.literal("setting"),
    owner: z.string().min(1),
    path: z.array(z.string().min(1)).min(1).readonly(),
    tiers: z.array(z.enum(SETTING_TIERS)).min(1).readonly(),
  }),
]);
export const sheetSlotDataSchema = z.strictObject({
  draft: z.literal(true).optional(),
  bindings: z.record(
    z.string(),
    z
      .strictObject({
        home: placementSchema,
        domain: domainDataSchema,
        per: z.enum(["subject", "route"]),
        label: z.string().optional(),
        default: z.unknown().optional(),
      })
      .refine(
        (b) =>
          b.home.at === "parameter"
            ? b.per === "subject"
            : b.home.at === "setting"
              ? b.per === "route"
              : true,
        "This home does not admit that row cardinality",
      ),
  ),
});
export type SheetSlotData = z.output<typeof sheetSlotDataSchema>;
const domainData = (domain: Domain): DomainData => {
  switch (domain.kind) {
    case "text":
    case "value":
    case "enum":
      return {
        kind: domain.kind,
        shape: JSON.parse(
          JSON.stringify(z.toJSONSchema(domain.shape), (key, value) =>
            key === "~standard" ? undefined : value,
          ),
        ),
      };
    case "object":
      return {
        kind: domain.kind,
        fields: Object.fromEntries(
          Object.entries(domain.fields).map(([key, value]) => [key, domainData(value)]),
        ),
      };
    case "options":
      return {
        kind: domain.kind,
        handle: domain.handle.key,
        ...(typeof domain.input === "function" ? {} : { input: { ...domain.input } }),
        persist: domain.persist,
        mode: domain.mode,
      };
    default:
      return domain;
  }
};
export function schemaOfData(domain: z.output<typeof domainDataSchema>): z.ZodType {
  if ("shape" in domain) return z.fromJSONSchema(domain.shape);
  if (domain.kind === "object")
    return z.strictObject(
      Object.fromEntries(
        Object.entries(domain.fields).map(([key, value]) => [key, schemaOfData(value)]),
      ),
    );
  if (domain.kind === "options") return z.string().min(1);
  return schemaOf(domain);
}
export const sheetSlotData = (slot: SheetSlot): SheetSlotData =>
  sheetSlotDataSchema.parse({
    ...(slot.draft ? { draft: true } : {}),
    bindings: Object.fromEntries(
      Object.entries(slot.bindings).map(([name, b]) => [
        name,
        {
          home: b.home,
          domain: domainData(b.domain),
          per: b.per,
          ...(b.label ? { label: b.label } : {}),
          ...(b.default !== undefined ? { default: b.default } : {}),
        },
      ]),
    ),
  });
export const writesRevit = (data: SheetSlotData) =>
  Object.values(data.bindings).some((b) => b.home.at === "parameter" || b.home.at === "store");

/* ── The host-computed 7-axis cell (wire-safe) ─────────────────────────────── */

/**
 * Where a cell's value came from, with Work split by author: `human` and `pea` never collapse to
 * one "work". `unknown` is Work a layer evaluated without saying who staged it.
 */
export const stateCellSourceSchema = z.enum([
  "human",
  "pea",
  "unknown",
  "model",
  "model-store",
  ...SETTING_TIERS,
  "default",
]);
export type StateCellSource = z.output<typeof stateCellSourceSchema>;
/** A drift axis: proven yes, proven no, or no evidence either way. */
const driftEvidenceSchema = z.union([z.boolean(), z.literal("unknown")]);
/**
 * Two drifts that a single flag conflated. `modelDrift`: the model changed beneath what Pe last
 * wrote (receipt evidence). `stagedDiffersFromModel`: the staged value is not what the model holds.
 */
export const cellDriftSchema = z.strictObject({
  modelDrift: driftEvidenceSchema,
  stagedDiffersFromModel: driftEvidenceSchema,
});
export type CellDrift = z.output<typeof cellDriftSchema>;
/** The one cell Host, Pea and Browser all project (ADR 0030 rule 8): data only, no callbacks. */
export const stateCellSchema = z.strictObject({
  binding: z.string().min(1),
  row: z.string().optional(),
  home: placementSchema,
  domain: domainDataSchema,
  value: z.unknown(),
  model: z.unknown(),
  /** `at` is null when the stored edit carries no stamp (a draft edit's `at` is optional). */
  pending: z
    .strictObject({ by: authorSchema, value: z.unknown(), at: z.string().nullable() })
    .nullable(),
  drift: cellDriftSchema,
  freshness: z.enum(["fresh", "stale", "unverified", "never"]),
  source: stateCellSourceSchema,
});
export type StateCellData = z.output<typeof stateCellSchema>;

export interface StateCellsInput {
  /** The route subject's rows, from the read's arguments (the Place's subject fields), never view state. */
  readonly rows: readonly string[];
  /** The route's Work document, or null before any is stored. */
  readonly work: unknown;
  /** The route's core read; absent before it lands. */
  readonly read?: unknown;
}

/** Structural equality, blind to key order. `canonicalRouteInput` reads null as `{}`, so null compares by identity. */
const same = (left: unknown, right: unknown) =>
  left === null || right === null
    ? left === right
    : canonicalRouteInput(left) === canonicalRouteInput(right);
/** A staged ADR 0030 edit as the sheet reads it: an edit with no valid author is not pending. */
const stagedEditSchema = z.object({
  value: z.unknown(),
  by: authorSchema,
  at: z.string().nullish(),
});
const stagedEdit = (held: unknown) => {
  const edit = (held as { edit?: unknown } | null | undefined)?.edit;
  if (typeof edit !== "object" || edit === null || !Object.hasOwn(edit, "value")) return undefined;
  const parsed = stagedEditSchema.safeParse(edit);
  return parsed.success ? parsed.data : undefined;
};
const settingTiers = (read: unknown, owner: string) =>
  (read as { settings?: Record<string, readonly SettingTierRead[]> } | undefined)?.settings?.[
    owner
  ];

/**
 * Every cell a sheet slot draws, as data (Seam 4). Pure: the same slot, rows, Work and read give the
 * same cells on every side. Only an ADR 0030 draft cell stages, since only it names its author; a
 * route-cardinality setting never stages in Work (its tiers are written through their own door).
 */
export function stateCells(slot: SheetSlot, input: StateCellsInput): readonly StateCellData[] {
  const { read, work } = input;
  return Object.entries(slot.bindings).flatMap(([binding, b]) => {
    const home = b.home;
    const domain = domainData(b.domain);
    const rows =
      b.per === "subject" ? (read !== undefined && b.rows?.(read)) || input.rows : [undefined];
    return rows.map((row): StateCellData => {
      const path = [...binding.split("."), ...(row === undefined ? [] : [row])];
      const held = path.reduce<unknown>(
        (doc, key) =>
          typeof doc === "object" && doc !== null
            ? (doc as Record<string, unknown>)[key]
            : undefined,
        work,
      );
      const edit = slot.draft && home.at !== "setting" ? stagedEdit(held) : undefined;
      const layer = read !== undefined ? b.model?.(read, row) : undefined;
      const model = layer?.value ?? null;
      const fallback = home.at === "setting" ? undefined : b.default;
      const tiers = home.at === "setting" ? settingTiers(read, home.owner) : undefined;
      // A setting's tiers are written through their own door, so a read tier cannot drift; an
      // unread one is no evidence either way.
      const modelDrift =
        home.at === "local"
          ? false
          : home.at === "setting"
            ? tiers === undefined
              ? "unknown"
              : false
            : (layer?.drift ?? "unknown");
      // A layer with no value (a refusal) observed nothing to compare the staged value against.
      const stagedDiffersFromModel =
        !edit || home.at === "local"
          ? false
          : layer && layer.value !== undefined
            ? !same(edit.value, layer.value)
            : "unknown";
      // Source names whichever branch produced `value`, never a layer that lost to the default.
      const layerSource = (): StateCellSource =>
        layer?.source === "work" ? (layer.by ?? "unknown") : (layer?.source ?? "model");
      const source: StateCellSource = edit
        ? edit.by
        : layer?.value != null
          ? layerSource()
          : fallback !== undefined
            ? "default"
            : layer?.value === null
              ? layerSource()
              : "unknown";
      return {
        binding,
        ...(row === undefined ? {} : { row }),
        home,
        domain,
        value: edit ? edit.value : (layer?.value ?? fallback ?? null),
        model,
        pending: edit ? { by: edit.by, value: edit.value, at: edit.at ?? null } : null,
        drift: { modelDrift, stagedDiffersFromModel },
        freshness:
          home.at === "setting"
            ? tiers
              ? "fresh"
              : "never"
            : layer
              ? (layer.freshness ?? "fresh")
              : home.at === "local"
                ? "fresh"
                : "never",
        source,
      };
    });
  });
}
