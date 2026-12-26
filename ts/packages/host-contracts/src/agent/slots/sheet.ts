import { z } from "zod";
import type { OpRequestOf } from "../../operation-types.ts";
import { authorSchema, type Author } from "../author.ts";
import { cellEditVersion, unreviewed } from "../draft.ts";
import type { native } from "../handle.ts";
import { canonicalRouteInput } from "../route-doc.ts";
import {
  SETTING_TIERS,
  serveSetting,
  type SettingTier,
  type SettingTierRead,
} from "../tiered-setting.ts";
import type { ValueSource } from "../work-value.ts";
import { schemaOf, type Domain as ValueDomain, type NumberDomain } from "./domain.ts";
export { schemaOf, type DomainValue, type EnumChoice } from "./domain.ts";
type OptionsRequest = OpRequestOf<"revit.catalog.field-options">;
type OptionsDomain = {
  kind: "options";
  handle: ReturnType<typeof native<"revit.catalog.field-options">>;
  input: OptionsRequest | ((read: unknown) => OptionsRequest);
  persist: "value" | "label";
  mode: "constraint" | "suggestion";
};

export type Domain = ValueDomain<OptionsDomain>;
export type Placement = z.output<typeof placementSchema>;

type BindingPer = "subject" | "route";

export interface CellLayer {
  readonly value: unknown;
  readonly source?: CellSource;
  readonly ref?: string;
  readonly freshness?: StateCellData["freshness"];
  readonly unit?: string;
  readonly refusal?: string;
  readonly note?: string;
  readonly drift?: boolean;
  readonly by?: Author;
}

export interface BindingDraw<R = any> {
  readonly label?: string;
  readonly default?: unknown;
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
export interface SheetSlot<
  B extends Readonly<Record<string, SheetBinding>> = Readonly<Record<string, SheetBinding>>,
> {
  readonly bindings: B;
  readonly draft?: true;
  readonly from?: (
    read: any,
    search: Readonly<Record<string, unknown>>,
  ) => { readonly says: string; readonly href?: string } | null;
  readonly empty?: (read: any) => string | null;
  readonly note?: (read: any) => string | null;
}

type CellSource = "work" | "model-store" | SettingTier | "default" | "model";
export const cellSource = (source: ValueSource): CellSource =>
  source === "Work" || source === "run" ? "work" : source;
export const espWord = (complete: boolean | null | undefined) =>
  complete ? "computed" : complete === false ? "partial" : "not computed";

export const SHEET_COMMANDS = { plan: "sheet.plan", apply: "sheet.apply" } as const;

type DomainData =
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
const placementSchema = z.discriminatedUnion("at", [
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
export const domainData = (domain: Domain): DomainData => {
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

export const domainOfData = (data: DomainData): Domain => {
  switch (data.kind) {
    case "number":
      return data;
    case "object":
      return {
        kind: "object",
        fields: Object.fromEntries(
          Object.entries(data.fields).map(([key, value]) => [key, domainOfData(value)]),
        ),
      };
    case "options":
      throw Error("an options domain needs a compiled product");
    case "enum": {
      const values: unknown = data.shape.enum;
      if (!Array.isArray(values) || !values.length)
        throw Error("an enum domain lists its values in shape.enum");
      const [first, ...rest] = values.map((value) => ({ value, label: String(value) }));
      return { kind: "enum", shape: z.fromJSONSchema(data.shape), choices: [first!, ...rest] };
    }
    case "text":
      return { kind: "text", shape: z.fromJSONSchema(data.shape) as z.ZodType<string | null> };
    case "value":
      return { kind: "value", shape: z.fromJSONSchema(data.shape) };
  }
};

const stateCellSourceSchema = z.enum([
  ...authorSchema.options,
  "unknown",
  "none",
  "model",
  "model-store",
  ...SETTING_TIERS,
  "default",
]);
type StateCellSource = z.output<typeof stateCellSourceSchema>;
const driftEvidenceSchema = z.union([z.boolean(), z.literal("unknown")]);
const cellDriftSchema = z.strictObject({
  modelDrift: driftEvidenceSchema,
  stagedDiffersFromModel: driftEvidenceSchema,
});
export const stateCellSchema = z.strictObject({
  binding: z.string().min(1),
  row: z.string().optional(),
  home: placementSchema,
  domain: domainDataSchema,
  value: z.unknown(),
  model: z.unknown(),
  pending: z
    .strictObject({
      by: authorSchema,
      acceptedBy: authorSchema.optional(),
      expectedVersion: z.string().optional(),
      value: z.unknown(),
      at: z.string().nullable(),
    })
    .nullable(),
  drift: cellDriftSchema,
  freshness: z.enum(["fresh", "stale", "unverified", "never"]),
  source: stateCellSourceSchema,
});
export type StateCellData = z.output<typeof stateCellSchema>;

const servedCellsSchema = z.object({ cells: z.array(stateCellSchema) });
export const servedCells = (read: unknown): readonly StateCellData[] | undefined =>
  servedCellsSchema.safeParse(read).data?.cells;

interface StateCellsInput {
  readonly rows: readonly string[];
  readonly work: unknown;
  readonly read?: unknown;
}

const same = (left: unknown, right: unknown) =>
  left === null || right === null
    ? left === right
    : canonicalRouteInput(left) === canonicalRouteInput(right);
const stagedEditSchema = z.object({
  value: z.unknown(),
  by: authorSchema,
  acceptedBy: authorSchema.optional(),
  at: z.string().nullish(),
});
const stagedEdit = (held: unknown) => {
  const edit = (held as { edit?: unknown } | null | undefined)?.edit;
  if (typeof edit !== "object" || edit === null || !("value" in edit)) return undefined;
  const parsed = stagedEditSchema.safeParse(edit);
  if (!parsed.success) return undefined;
  return unreviewed(parsed.data)
    ? { ...parsed.data, expectedVersion: cellEditVersion(edit) }
    : parsed.data;
};
const settingTiers = (read: unknown, owner: string) =>
  (read as { settings?: Record<string, readonly SettingTierRead[]> } | undefined)?.settings?.[
    owner
  ];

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
      const modelDrift =
        home.at === "local"
          ? false
          : home.at === "setting"
            ? tiers === undefined
              ? "unknown"
              : false
            : (layer?.drift ?? "unknown");
      const stagedDiffersFromModel =
        edit === undefined
          ? false
          : layer && layer.value !== undefined
            ? !same(edit.value, layer.value)
            : home.at === "local"
              ? false
              : "unknown";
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
              : "none";
      return {
        binding,
        ...(row === undefined ? {} : { row }),
        home,
        domain,
        value: edit ? edit.value : (layer?.value ?? fallback ?? null),
        model,
        pending: edit ? { ...edit, at: edit.at ?? null } : null,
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
