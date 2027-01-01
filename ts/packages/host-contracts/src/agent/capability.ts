import { capabilityFamilySchema } from "./capability-family.ts";
import { capabilityNeedsSchema } from "./capability-needs.ts";
import { discoveryMachine, discoveryMachineSchema } from "./discovery-machine.ts";
import { z } from "zod";
import {
  capabilityProjectionSchema,
  contributionKindSchema,
  contributionSourcePath,
  contributionSourceSchema,
  isCanonicalSlug,
  pageSlugOf,
  parseContributionKey,
} from "./contribution.ts";
import { machineSchema } from "./machine.ts";
export const DO_CAPABILITY_KINDS = ["op", "script", "page", "tool", "revit"] as const;
type DoCapabilityKind = (typeof DO_CAPABILITY_KINDS)[number];

const capabilityKindSchema = z.enum([
  "op",
  "tool",
  "revit",
  "route-doc",
  "route-command",
  ...contributionKindSchema.options,
  "document",
  "recent",
]);
type CapabilityKind = z.infer<typeof capabilityKindSchema>;

export const isDoToolRoute = (route: { key: string; listed: boolean }) =>
  route.listed && route.key !== "runs";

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

export const capabilityAssetPathSchema = z
  .string()
  .regex(/^\/(?!\/)[^\\\u0000-\u0020\u007f]*$/u, "Expected a same-origin path");
const capabilityIconSchema = z.union([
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

const capabilitySchema = z
  .object({
    key: z.string().min(1),
    kind: capabilityKindSchema,
    icon: capabilityIconSchema,
    title: z.string(),
    family: capabilityFamilySchema.optional(),
    home: z.enum(["user", "firm", "project"]).optional(),
    finds: z.array(z.string()).optional(),
    description: z.string(),
    needs: capabilityNeedsSchema,
    effect: z.enum(["query", "command"]),
    mutates: z.boolean(),
    input: z.record(z.string(), z.unknown()),
    output: z.record(z.string(), z.unknown()).optional(),
    availability: z
      .object({
        state: z.enum(["available", "unavailable", "unknown"]),
        reason: z.string().optional(),
      })
      .optional(),
    source: z.string(),
    package: contributionSourceSchema.optional(),
    projection: capabilityProjectionSchema.optional(),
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

export const capabilityRecentSchema = z.object({
  title: z.string(),
  path: z.string(),
  isCloud: z.boolean(),
  region: z.string().nullable(),
  projectGuid: z.string().nullable(),
  modelGuid: z.string().nullable(),
  year: z.number(),
  savedYear: z.number().nullable(),
  rank: z.number(),
});
export type CapabilityRecent = z.infer<typeof capabilityRecentSchema>;

export const capabilitySourceStatusSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("ready"), reason: z.string().optional() }),
  z.strictObject({ state: z.literal("unknown"), reason: z.string() }),
]);

export const capabilityCatalogSchema = z.object({
  at: z.string(),
  bridgeSessionId: z.string().optional(),
  machine: z
    .lazy(() => z.union([discoveryMachineSchema, machineSchema]))
    .transform(discoveryMachine),
  recents: z.array(capabilityRecentSchema).optional(),
  sources: z.record(z.string(), capabilitySourceStatusSchema),
  diagnostics: z.array(
    z.discriminatedUnion("code", [
      z.strictObject({
        code: z.literal("page.noncanonical-folder"),
        folder: z.string().min(1),
        canonicalSlug: z.string().refine(isCanonicalSlug, "Expected a canonical scratch Page slug"),
        message: z.string().min(1),
      }),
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

export function parseRouteKey(key: string): { route: string; member?: string } | null {
  if (!key.startsWith("route:")) return null;
  const rest = key.slice("route:".length);
  const dot = rest.indexOf(".");
  return dot === -1 ? { route: rest } : { route: rest.slice(0, dot), member: rest.slice(dot + 1) };
}

export const capabilityFindQuerySchema = z.object({
  key: z.string().min(1).optional(),
  query: z.string().optional(),
  kind: capabilityKindSchema.optional(),
  family: capabilityFamilySchema.optional(),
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
