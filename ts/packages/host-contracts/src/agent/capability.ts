import { capabilityNeedsSchema, type CapabilityNeeds } from "./capability-needs.ts";
import { discoveryMachine, discoveryMachineSchema } from "./discovery-machine.ts";
/**
 * Capability — the ONE row type every pea door reads. Ops, route documents, route commands,
 * pod buttons, and skills project into this shape; `pe_find` ranks it, `pe_read` runs the
 * non-mutating rows, and Do has five actionable kinds. Ranking and the
 * `needs` filter replace hiding.
 */
import { z } from "zod";
import {
  capabilityProjectionSchema,
  contributionKindSchema,
  contributionSourcePath,
  contributionSourceSchema,
  scriptModeSchema,
  isCanonicalSlug,
  pageSlugOf,
  parseContributionKey,
} from "./contribution.ts";
import { machineSchema } from "./machine.ts";
import { principalSchema, type Principal } from "./principal.ts";
import type { HostOperationActor } from "@pe/host-contracts/contracts";

/** Project C# source metadata once; Work and semantic commands use actual principals. */
export const nativePrincipals = (actor: HostOperationActor | undefined): Principal[] | undefined =>
  actor === "human" ? ["human"] : undefined;

/** Native/Work metadata projects to actual callers; service contexts never operate the product. */
export function capabilityPrincipals(
  mutates: boolean,
  principal?: readonly Principal[],
): Principal[] {
  return principal
    ? [...principal]
    : mutates
      ? ["human", "pea", "page"]
      : ["human", "pea", "page", "external-mcp"];
}

export const DO_CAPABILITY_KINDS = ["op", "script", "page", "tool", "revit"] as const;
export type DoCapabilityKind = (typeof DO_CAPABILITY_KINDS)[number];
const doCapabilityKindSchema = z.enum(DO_CAPABILITY_KINDS);
export const isDoCapabilityKind = (kind: string): kind is DoCapabilityKind =>
  doCapabilityKindSchema.safeParse(kind).success;

export const capabilityKindSchema = z.enum([
  "op",
  "tool",
  "revit",
  "route-doc",
  "route-command",
  ...contributionKindSchema.options,
  "document",
  "recent",
]);
export type CapabilityKind = z.infer<typeof capabilityKindSchema>;

export const revitCommandKey = (commandId: string) => `revit:${commandId}` as const;
export const routeOpenKey = (tool: string) => `route:${tool}.open` as const;

/** The Ops console is person-only. Pea invokes catalog operations directly. */
export const isDoToolRoute = (route: { key: string; directory: boolean }) =>
  route.directory && route.key !== "ops";

/** Ribbon command IDs are opaque and case-sensitive. Only the prefix belongs to the key codec. */
export function doCapabilityKindOf(key: string): DoCapabilityKind | null {
  const reference = parseContributionKey(key);
  if (reference?.kind === "page" || reference?.kind === "script") return reference.kind;
  if (/^op:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)) return "op";
  const route = parseRouteKey(key);
  if (route?.member === "open" && isCanonicalSlug(route.route)) return "tool";
  if (key.startsWith("revit:")) {
    const id = key.slice("revit:".length);
    if (id && id === id.trim() && !/[\u0000-\u001f\u007f]/u.test(id)) return "revit";
  }
  return null;
}
export const doCapabilityKeySchema = z
  .string()
  .refine((key) => doCapabilityKindOf(key) !== null, "Expected a canonical Do key");

export const capabilityAssetPathSchema = z
  .string()
  .regex(/^\/(?!\/)[^\\\u0000-\u0020\u007f]*$/u, "Expected a same-origin path");
export const capabilityIconSchema = z.union([
  z.strictObject({ glyph: z.string().min(1) }),
  z.strictObject({ image: capabilityAssetPathSchema }),
]);
export type CapabilityIcon = z.infer<typeof capabilityIconSchema>;

const defaultGlyph = {
  op: "Zap",
  script: "FileCode",
  page: "PanelTop",
  tool: "Wrench",
  revit: "Command",
  "route-doc": "FileText",
  "route-command": "MousePointer2",
  skill: "BookOpen",
  member: "File",
  document: "Building2",
  recent: "History",
} satisfies Record<CapabilityKind, string>;

export const defaultCapabilityIcon = (kind: CapabilityKind): CapabilityIcon => ({
  glyph: defaultGlyph[kind],
});

export { capabilityNeedsSchema, type CapabilityNeeds } from "./capability-needs.ts";

export const capabilitySchema = z
  .object({
    /** Compiled keys retain their grammar; packaged keys use the contribution codec. */
    key: z.string().min(1),
    kind: capabilityKindSchema,
    icon: capabilityIconSchema,
    title: z.string(),
    /** Search words, ranked like capability keys. */
    finds: z.array(z.string()).optional(),
    /** Routing text — the only place capability prose lives. */
    description: z.string(),
    needs: capabilityNeedsSchema,
    effect: z.enum(["query", "command"]),
    /** Search projection; effect is the execution classification. */
    mutates: z.boolean(),
    principal: z.array(principalSchema).min(1),
    /** JSON Schema of the row's input. */
    input: z.record(z.string(), z.unknown()),
    output: z.record(z.string(), z.unknown()).optional(),
    /** Compiled vocabulary survives an unavailable or unknown live session. */
    availability: z
      .object({
        state: z.enum(["available", "unavailable", "unknown"]),
        reason: z.string().optional(),
      })
      .optional(),
    /** Who generated this row: catalog, route registry, pod.json, skills. */
    source: z.string(),
    package: contributionSourceSchema.optional(),
    projection: capabilityProjectionSchema.optional(),
    /** A packaged script's declared mode: every door's default, and `ReadOnly` makes the row a read. */
    mode: scriptModeSchema.optional(),
    /** Ranking nudge: the op catalog's DefaultVisible tier ranks first; nothing is hidden. */
    rank: z.number().default(0),
  })
  .strict()
  .superRefine((row, ctx) => {
    if ((row.kind === "tool" || row.kind === "revit") && doCapabilityKindOf(row.key) !== row.kind)
      ctx.addIssue({
        code: "custom",
        message: "Do capability must name its canonical kind and key",
      });
    const packaged = contributionKindSchema.safeParse(row.kind).success;
    const reference = parseContributionKey(row.key);
    if (
      packaged &&
      (!reference ||
        reference.kind !== row.kind ||
        !row.package ||
        row.package.id !== reference.packageId ||
        row.package.path !== contributionSourcePath(reference))
    )
      ctx.addIssue({
        code: "custom",
        message: "Packaged capability must name its canonical key and admitted entry bytes",
      });
    if (!packaged && (reference || row.package || row.projection))
      ctx.addIssue({
        code: "custom",
        message: "Compiled capability cannot assert package identity",
      });
    if (row.kind === "member" && (row.mutates || row.needs !== "nothing"))
      ctx.addIssue({ code: "custom", message: "Members are read/mention-only" });
  });
export type Capability = z.infer<typeof capabilitySchema>;

/** One entry of Revit's per-year recent documents, as `pe-revit doc list --recent` reads it. */
export const capabilityRecentSchema = z.object({
  title: z.string(),
  /** A local path, or the `cld://<region>/{project}<name>/{model}<name>.rvt` a cloud model opens by. */
  path: z.string(),
  isCloud: z.boolean(),
  region: z.string().nullable(),
  projectGuid: z.string().nullable(),
  modelGuid: z.string().nullable(),
  /** The Revit year whose recent list holds it. */
  year: z.number(),
  /** The year the file was saved in; null for a cloud model or an unreadable file. */
  savedYear: z.number().nullable(),
  /** 1 is that year's most recent. */
  rank: z.number(),
});
export type CapabilityRecent = z.infer<typeof capabilityRecentSchema>;

/** What `GET /pe/capabilities` serves: rows plus the orientation `pe_find` folds in. */
export const capabilitySourceStatusSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("ready"), reason: z.string().optional() }),
  z.strictObject({ state: z.literal("unknown"), reason: z.string() }),
]);
export type CapabilitySourceStatus = z.infer<typeof capabilitySourceStatusSchema>;

export const capabilityCatalogSchema = z.object({
  at: z.string(),
  /** The bridge session the op rows were read from, when one answered. */
  bridgeSessionId: z.string().optional(),
  machine: z
    .lazy(() => z.union([discoveryMachineSchema, machineSchema]))
    .transform(discoveryMachine),
  /** Revit's recent documents (no Revit needed); absent when the catalog was built without them. */
  recents: z.array(capabilityRecentSchema).optional(),
  /** Per-source outcome; a source that could not answer says why instead of hiding rows. */
  sources: z.record(z.string(), capabilitySourceStatusSchema),
  /** Warnings about scratch Page folders; a noncanonical one still works when its name is safe. */
  diagnostics: z.array(
    z.discriminatedUnion("code", [
      z.strictObject({
        code: z.literal("page.noncanonical-folder"),
        folder: z.string().min(1),
        canonicalSlug: z.string().refine(isCanonicalSlug, "Expected a canonical scratch Page slug"),
        message: z.string().min(1),
      }),
      /** Folders that differ only by case: none of them is a Page until one is renamed. */
      z.strictObject({
        code: z.literal("page.folder-collision"),
        folders: z.array(z.string().min(1)).min(2),
        message: z.string().min(1),
      }),
    ]),
  ),
  capabilities: z.array(capabilitySchema),
});
export type CapabilityCatalog = z.infer<typeof capabilityCatalogSchema>;

export type PageCatalog = {
  readonly capabilities: readonly {
    readonly kind: CapabilityKind;
    readonly key: string;
    readonly title: string;
    readonly projection?: Pick<NonNullable<Capability["projection"]>, "pageNeeds">;
  }[];
};

/** The Pages in a capability catalogue, keyed by published slug. */
export const pagesOf = (catalog: PageCatalog | undefined) =>
  (catalog?.capabilities ?? []).flatMap((row) => {
    const slug = row.kind === "page" ? pageSlugOf(row.key) : null;
    return slug
      ? [{ slug, title: row.title, needs: row.projection?.pageNeeds ?? ("none" as const) }]
      : [];
  });

export const capabilitySearchSchema = capabilityCatalogSchema.pick({
  bridgeSessionId: true,
  capabilities: true,
  sources: true,
  diagnostics: true,
});
export type CapabilitySearch = z.infer<typeof capabilitySearchSchema>;

/** `route:families.edit` → `{ route: "families", member: "edit" }`; `route:families` → member undefined. */
export function parseRouteKey(key: string): { route: string; member?: string } | null {
  if (!key.startsWith("route:")) return null;
  const rest = key.slice("route:".length);
  const dot = rest.indexOf(".");
  return dot === -1 ? { route: rest } : { route: rest.slice(0, dot), member: rest.slice(dot + 1) };
}

export interface CapabilityQuery {
  key?: string;
  query?: string;
  kind?: CapabilityKind;
  actions?: boolean;
  needs?: CapabilityNeeds;
  mutates?: boolean;
  limit?: number;
}

/** Serialized query parameters on GET /pe/capabilities. */
export const capabilityFindQuerySchema = z.object({
  key: z.string().min(1).optional(),
  query: z.string().optional(),
  kind: capabilityKindSchema.optional(),
  actions: z
    .literal("true")
    .transform(() => true)
    .optional(),
  needs: capabilityNeedsSchema.optional(),
  mutates: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  target: z.string().optional(),
  session: z.string().optional(),
  sdk: z.string().optional(),
});

/** Rank action matches by relevance and readiness, with deterministic row ordering. */
export function findCapabilities(
  rows: readonly Capability[],
  query: CapabilityQuery,
): Capability[] {
  const terms = (query.query ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 1);
  const filtered = rows.filter(
    (row) =>
      (query.key === undefined || row.key === query.key) &&
      (query.kind === undefined || row.kind === query.kind) &&
      (!query.actions || doCapabilityKindOf(row.key) !== null) &&
      (query.needs === undefined ||
        row.needs === query.needs ||
        (query.needs === "document" &&
          (row.needs === "project-document" || row.needs === "family-document"))) &&
      (query.mutates === undefined || row.mutates === query.mutates),
  );
  const scored = filtered
    .map((row) => ({ row, ...scoreCapability(row, terms) }))
    .filter((entry) => terms.length === 0 || entry.score > 0)
    .sort(
      (a, b) =>
        (query.actions ? b.quality - a.quality || actionReady(b.row) - actionReady(a.row) : 0) ||
        b.score - a.score ||
        b.row.rank - a.row.rank ||
        a.row.key.localeCompare(b.row.key),
    );
  return scored.slice(0, query.limit ?? 8).map((entry) => entry.row);
}

const actionReady = (row: Capability) =>
  Number(!row.availability || row.availability.state === "available");

function scoreCapability(row: Capability, terms: readonly string[]) {
  if (terms.length === 0) return { score: 0, quality: 0 };
  const key = row.key.toLowerCase();
  const finds = row.finds?.map((find) => find.toLowerCase()) ?? [];
  const title = row.title.toLowerCase();
  const description = row.description.toLowerCase();
  let score = 0;
  let quality = 0;
  for (const term of terms) {
    const keyMatch = key.includes(term) ? 4 : 0;
    const aliasMatch = finds.some((find) => find.includes(term)) ? 4 : 0;
    const titleMatch = title.includes(term) ? 3 : 0;
    const descriptionMatch = description.includes(term) ? 1 : 0;
    score += keyMatch + aliasMatch + titleMatch + descriptionMatch;
    // Repeating a term across fields refines ordering within one readiness group.
    quality += Math.max(keyMatch, aliasMatch, titleMatch, descriptionMatch);
  }
  return { score, quality };
}

/** The compressed map: counts per kind and a few rows per kind. Map before territory. */
export function capabilityMap(rows: readonly Capability[], perKind = 4) {
  const kinds = capabilityKindSchema.options.map((kind) => {
    const of = rows.filter((row) => row.kind === kind).sort((a, b) => b.rank - a.rank);
    return {
      kind,
      count: of.length,
      mutating: of.filter((row) => row.mutates).length,
      top: of.slice(0, perKind).map((row) => ({ key: row.key, title: row.title })),
    };
  });
  return { total: rows.length, kinds: kinds.filter((entry) => entry.count > 0) };
}
