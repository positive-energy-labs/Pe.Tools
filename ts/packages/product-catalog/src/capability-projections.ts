import {
  cellEditRequestSchema,
  PARAMETER_VALUES_ROUTE,
  workKeySchema,
  defaultCapabilityIcon,
  isDoToolRoute,
  packageProjectionSchema,
  parseContributionKey,
  routeAddress,
  routeFacingSchema,
  routeViewRoutes,
  type Capability,
  type RouteStateSpec,
  type RouteViewRoute,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { z } from "zod";

import { isReadEffect, type HostOperationDefinition } from "@pe/host-contracts/contracts";
import type { CapabilitySources, ScriptRevision } from "./capability-rows.ts";
import { productCells } from "./product-contracts.generated.ts";
import { isTsOnlyOperationKey } from "./product-operations.generated.ts";
import type { SkillSnapshot } from "./skill-snapshot.ts";

export type PackageProjection = z.infer<typeof packageProjectionSchema>;

const routeNeeds = (spec: Pick<RouteStateSpec<z.ZodType>, "scopeKind">): "document" | "nothing" =>
  spec.scopeKind === "file" ? "nothing" : "document";

const routeOpenKey = (tool: string) => `route:${tool}.open` as const;
const pageOf = (key: string) => routeManifest.find((route) => route.key === key);
const pageFinds = (key: string) => [...(pageOf(key)?.aliases ?? [])];

export type OpsCatalogEntry = HostOperationDefinition & {};

export function dynamicCapabilityProvider(
  sources: CapabilitySources,
  scriptRevision: ScriptRevision,
): Capability[] {
  return [
    ...sources.routes.flatMap(routeRows),
    ...routeViewRoutes.flatMap(routeViewRows),
    ...routeManifest.filter(isDoToolRoute).map(
      (route): Capability => ({
        key: routeOpenKey(route.key),
        kind: "tool",
        icon: { glyph: route.icon },
        title: `Open the ${route.title} page`,
        description: route.blurb,
        finds: [...route.aliases],
        needs: "nothing",
        effect: "command",
        mutates: false,
        input: {},
        source: "route directory",
        rank: 1,
      }),
    ),
    ...routeManifest
      .filter(({ key }) => !sources.routes.some((route) => route.route === key))
      .map(
        ({ key, title, aliases }): Capability => ({
          key: `route:${key}`,
          kind: "route-doc",
          icon: defaultCapabilityIcon("route-doc"),
          title: `${title} page: its fields and verbs`,
          description: `Read the current ${key} route graph, field schemas and verb input schemas from the host.`,
          finds: [...aliases],
          needs: "nothing",
          effect: "query",
          mutates: false,
          input: {},
          source: "route graph",
          rank: 1,
        }),
      ),
    ...sources.packages.flatMap((pod) => packageRows(pod, sources.scriptIcons, scriptRevision)),
    ...sources.skills.map(skillRow),
    ...(sources.pages ?? []),
  ];
}

const visibilityRank: Record<string, number> = {
  DefaultVisible: 2,
  EscalationVisible: 1,
  ExpertOnly: 0,
};

export function opRow(op: OpsCatalogEntry): Capability {
  const mutates = !isReadEffect(op.effect);
  return {
    key: `op:${op.key}`,
    kind: "op",
    icon: defaultCapabilityIcon("op"),
    title: op.displayName ?? op.key,
    description: [op.description ?? "", ...(op.callGuidance ?? [])].filter(Boolean).join(" "),
    ...(op.searchTerms?.length ? { finds: [...op.searchTerms] } : {}),
    needs: op.needs === "nothing" && !isTsOnlyOperationKey(op.key) ? "session" : op.needs,
    effect: mutates ? "command" : "query",
    mutates,
    input: parseSchema(op.requestSchemaJson),
    output: op.responseSchemaJson ? parseSchema(op.responseSchemaJson) : undefined,
    source: "catalog",
    rank: visibilityRank[op.visibility ?? "DefaultVisible"] ?? 0,
  };
}

function routeViewRows(route: RouteViewRoute): Capability[] {
  const {
    title,
    agent: { policy, keys, fields },
  } = routeAddress(route);
  const sets = Object.keys(fields.shape);
  const lower = title.toLowerCase();
  return [
    {
      key: `route:${route}.view`,
      kind: "route-command",
      icon: defaultCapabilityIcon("route-command"),
      title: `${title} visible view`,
      description: `Read the ${title} page associated with this conversation in the person's browser: its keys (${keys.join(", ")}; settable: ${sets.join(", ")}) with their current values, the identity of what is shown, and the facts it derives. ${policy} Needs a window showing it; ${`route:${route}.set`} needs none. If two panes are open, pass an instance from the ambiguity result. No Revit read.`,
      finds: [lower, "visible", "page", "what am I looking at", ...pageFinds(route)],
      needs: "nothing",
      effect: "query",
      mutates: false,
      input: z.toJSONSchema(z.object({ instance: z.uuid().optional() })) as Record<string, unknown>,
      source: "browser Page",
      rank: 2,
    },
    {
      key: `route:${route}.set`,
      kind: "route-command",
      icon: defaultCapabilityIcon("route-command"),
      title: `Set ${title} visible view`,
      description: `${policy} Opens or changes this tool's Place on a document in Pe itself; no browser window is needed, and a window showing this conversation draws the result. Omit place to open the tool on documentKey's document with the keys you pass: the newest Place there already holding them, else a new one seeded with them (a Place someone else is using is never changed this way). Pass place (from an earlier answer) to change that Place. With facing (tutorial or settings) a window shows the tool's Tutorial or its settings in front of it; facing alone sets nothing. Pass a nonempty subset of ${sets.join(", ")}. The answer is Pe's saved Place, or why it was refused.`,
      finds: [lower, "filter", "visible", "page", "show", ...pageFinds(route)],
      needs: "nothing",
      effect: "command",
      mutates: true,
      input: z.toJSONSchema(
        z.object({
          place: z.uuid().optional(),
          facing: routeFacingSchema.optional(),
          ...fields.partial().shape,
        }),
        { io: "input", unrepresentable: "any" },
      ) as Record<string, unknown>,
      source: "browser Page",
      rank: 2,
    },
  ];
}

type CellDomain = {
  readonly kind: string;
  readonly unit?: string;
  readonly fields?: Readonly<Record<string, CellDomain>>;
};
const domainUnits = (d: CellDomain): string[] => [
  ...(d.unit ? [d.unit] : []),
  ...Object.values(d.fields ?? {}).flatMap(domainUnits),
];

function routeRows(spec: RouteStateSpec<z.ZodType>): Capability[] {
  const scopeHint = "Read the current Work before editing it with its revision.";
  const needs = routeNeeds(spec);
  const cells = Object.entries(productCells(spec.route) ?? {});
  const title = pageOf(spec.route)?.title ?? spec.title;
  const finds = [
    ...new Set([
      ...(spec.finds ?? []),
      ...pageFinds(spec.route),
      ...(cells.length ? ["stage"] : []),
      ...cells.flatMap(([, cell]) => (cell.label ? [cell.label] : [])),
    ]),
  ];
  const cellGuide =
    spec.route === PARAMETER_VALUES_ROUTE
      ? ' Stage edits with {edits:[{target:{at:"parameter",element:"<UniqueId>",parameter:"Flow"},text:"450 CFM"}]}. Alternatively supply target.canonical from Work instead of element and parameter. clear blanks Revit on apply. drop removes the draft. Preview and apply with op:sheet.plan and op:sheet.apply. Use op:sheet.written for restores.'
      : cells.length
        ? ` Cells: ${cells.map(([n, c]) => `${n} (${[c.label, ...domainUnits(c.domain), `per ${c.per}`].filter(Boolean).join(", ")})`).join(", ")}. Stage with {edits: [{target: {at: "cell", product: "${spec.route}", cell: "<cell>", subject: "UniqueId:<uniqueId>"}, value}]}.`
        : "";
  const read: Capability = {
    key: `route:${spec.route}`,
    kind: "route-doc",
    icon: defaultCapabilityIcon("route-doc"),
    title,
    description: `Read the ${title} document you co-edit with the user: current doc, revision, handle and host route graph with real field and verb input schemas. Pass input {schema: true} only when you need its JSON Schema. ${spec.description} ${scopeHint}`,
    finds,
    needs,
    effect: "query",
    mutates: false,
    input: z.toJSONSchema(z.object({ schema: z.boolean().optional() })) as Record<string, unknown>,
    source: "route registry",
    rank: 1,
  };
  const edit: Capability = {
    key: `route:${spec.route}.edit`,
    kind: "route-doc",
    icon: defaultCapabilityIcon("route-doc"),
    title: `${title}: edit`,
    description: `Edit shared Work with expectedRevision from the read. Each cell holds one staged edit; either author may replace it. What Pea stages waits for the person to accept or reject it. Attribution and host evidence are host-owned. Omit value to delete an authored key. To take back your own edit, use route:${spec.route}.history, never a null or cleared value. ${spec.finds?.join(" ") ?? ""} ${scopeHint}${cellGuide}`,
    finds: [...finds, "edit", "change", "set"],
    needs,
    effect: "command",
    mutates: true,
    input: (({ $schema: _s, ...rest }) => rest)(
      z.toJSONSchema(
        cellEditRequestSchema
          .pick({ edits: true, seen: true, label: true, into: true })
          .partial()
          .extend({
            patches: z
              .array(
                z.object({ path: z.array(z.union([z.string(), z.number()])), value: z.unknown() }),
              )
              .min(1)
              .optional(),
          }),
        { unrepresentable: "any" },
      ) as Record<string, unknown>,
    ),
    source: "route registry",
    rank: 1,
  };
  const history: Capability = {
    key: `route:${spec.route}.history`,
    kind: "route-doc",
    icon: defaultCapabilityIcon("route-doc"),
    title: `${title}: undo or redo`,
    description: `Undo or redo your own last step through the host Timeline, the door the user's Undo uses for theirs: undo restores what your step changed (no null placeholders) as one new revision, and redo puts it back. It never takes the user's step. Refuses, writing nothing, when a Revit write already consumed the step, when its values changed elsewhere, or when you have no step left. ${scopeHint}`,
    finds: ["undo", "redo", "revert", "take back", "roll back edit"],
    needs,
    effect: "command",
    mutates: true,
    input: z.toJSONSchema(
      z.object({
        direction: z.enum(["undo", "redo"]),
        works: z
          .array(workKeySchema)
          .optional()
          .describe("Additional Work keys in a mixed gesture."),
      }),
    ) as Record<string, unknown>,
    source: "route registry",
    rank: 0,
  };
  return [read, edit, history];
}

function packageRows(
  pod: PackageProjection,
  icons: CapabilitySources["scriptIcons"],
  scriptRevision: ScriptRevision,
): Capability[] {
  if (pod.diagnostics.some((d) => d.severity === "error")) return [];
  return pod.contributions
    .filter((c) => {
      const kind = parseContributionKey(c.key)?.kind;
      return kind === "script" || kind === "member";
    })
    .map((entry) => {
      const reference = parseContributionKey(entry.key)!;
      const member = pod.members.find((m) => m.path === entry.sourcePath)!;
      const writes = reference.kind === "script";
      const node = writes && reference.path.endsWith(".ts");
      return {
        key: entry.key,
        kind: reference.kind,
        icon: icons?.get(entry.key) ?? defaultCapabilityIcon(reference.kind),
        title: entry.title,
        description:
          entry.description ||
          (node
            ? "Runs this TypeScript file with the Host's Node, no Revit needed; input reaches it as JSON and its printed JSON comes back."
            : reference.kind === "script"
              ? "Runs the admitted source through scripting.execute; pass rollback: true to preview target-document changes."
              : reference.kind === "member"
                ? "Read or mention this member. It cannot execute."
                : "Read this Page's shared state or append events through pe_do."),
        needs: reference.kind === "script" && !node ? "document" : "nothing",
        effect: writes ? "command" : "query",
        mutates: writes,
        input: reference.kind === "script" ? podInputSchema : {},
        package: {
          id: pod.id,
          path: member.path,
          sha256: reference.kind === "script" ? scriptRevision(pod.members) : member.sha256,
        },
        projection: entry.projection,
        source: "packages",
        rank: reference.kind === "script" ? 1 : 0,
      };
    });
}

const podInputSchema = z.toJSONSchema(
  z.object({
    input: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('What the script reads with Arg<T>("name"): one JSON object, at most 256 KiB.'),
    rollback: z
      .boolean()
      .optional()
      .describe("Preview changes to the target document only and roll them back."),
    timeoutSeconds: z.number().int().min(1).max(3600).optional(),
  }),
) as Record<string, unknown>;

function skillRow(skill: SkillSnapshot): Capability {
  const line = (name: string) =>
    new RegExp(`^${name}:\\s*(.+)$`, "m").exec(skill.content)?.[1]?.trim() ?? "";
  const description = line("description");
  const finds = line("finds")
    .split(",")
    .map((find) => find.trim())
    .filter(Boolean);
  return {
    key: skill.key,
    kind: "skill",
    icon: defaultCapabilityIcon("skill"),
    title: skill.name.replaceAll("-", " ").replace(/^./, (first) => first.toUpperCase()),
    description,
    ...(finds.length ? { finds } : {}),
    ...(skill.home !== "product" && { home: skill.home }),
    needs: "nothing",
    effect: "query",
    mutates: false,
    input: {},
    source: "skills",
    package: skill.package,
    rank: 3,
  };
}

function parseSchema(json: string | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
