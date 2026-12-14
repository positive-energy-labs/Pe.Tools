import {
  ROUTE_DIRECTORY,
  agentFields,
  builtinViewRoute,
  capabilityPrincipals,
  defaultCapabilityIcon,
  isDoToolRoute,
  nativePrincipals,
  packageProjectionSchema,
  parseContributionKey,
  routeAddress,
  routeFacingSchema,
  routeViewRoutes,
  viewRoute,
  type Capability,
  type RouteStateSpec,
  type ViewRoute,
} from "@pe/host-contracts/agent";
import { z } from "zod";

import type { AdmittedListing } from "./capability-rows.ts";

import { isReadEffect, type HostOperationDefinition } from "@pe/host-contracts/contracts";
import type { CapabilitySources, ScriptRevision } from "./capability-rows.ts";
import { isTsOnlyOperationKey } from "./product-operations.generated.ts";
import type { SkillSnapshot } from "./skill-snapshot.ts";

export type PackageProjection = z.infer<typeof packageProjectionSchema>;

/** What a caller must supply before this route's Work opens: an open document, or nothing. */
const routeNeeds = (spec: Pick<RouteStateSpec<z.ZodType>, "scopeKind">): "document" | "nothing" =>
  spec.scopeKind === "file" ? "nothing" : "document";

const routeOpenKey = (tool: string) => `route:${tool}.open` as const;

/** Every leasing route once: builtin agent addresses, then registered opt-in admissions. */
const viewRoutes = (admitted: readonly AdmittedListing[]): ViewRoute[] => [
  ...routeViewRoutes.map(
    (key) => viewRoute(key, admitted.find((each) => each.key === key) ?? null)!,
  ),
  ...admitted.flatMap((each) =>
    builtinViewRoute(each.key) ? [] : (viewRoute(each.key, each) ?? []),
  ),
];

export type OpsCatalogEntry = HostOperationDefinition & {
  principal?: readonly import("@pe/host-contracts/agent").Principal[];
};
export function podCapabilities(): Capability[] {
  return [];
}

/** The runtime provider for packages, skills, Pages, route Work docs and leased views. */
export function dynamicCapabilityProvider(
  sources: CapabilitySources,
  scriptRevision: ScriptRevision,
): Capability[] {
  const admitted = sources.admittedRoutes?.() ?? [];
  return [
    // V3: every admitted route's Work is a Pea door, builtin or Pod; a builtin registration already listed is not repeated.
    ...[
      ...sources.routes,
      ...admitted.flatMap((view) =>
        view.work && !sources.routes.some((spec) => spec.route === view.work!.route)
          ? [view.work]
          : [],
      ),
    ].flatMap(routeRows),
    ...viewRoutes(admitted).flatMap(routeViewRows),
    ...ROUTE_DIRECTORY.filter(isDoToolRoute).map(
      (route): Capability => ({
        key: routeOpenKey(route.key),
        kind: "tool",
        icon: { glyph: route.iconKey },
        title: route.title,
        description: route.description,
        needs: "nothing",
        effect: "command",
        mutates: false,
        principal: ["human", "pea", "page"],
        input: {},
        source: "route directory",
        rank: 1,
      }),
    ),
    ...admitted
      .filter((route) => !ROUTE_DIRECTORY.some((builtin) => builtin.key === route.key))
      .map(
        (route): Capability => ({
          key: routeOpenKey(route.key),
          kind: "tool",
          icon: defaultCapabilityIcon("tool"),
          title: route.title,
          description: `Open ${route.title}.`,
          needs: "nothing",
          effect: "command",
          mutates: false,
          principal: ["human", "pea", "page"],
          input: {},
          source: "route registration",
          rank: 1,
        }),
      ),
    ...[...new Set([...ROUTE_DIRECTORY.map((row) => row.key), ...admitted.map((row) => row.key)])]
      .filter(
        (key) =>
          !sources.routes.some((route) => route.route === key) &&
          !admitted.some((row) => row.work?.route === key),
      )
      .map(
        (key): Capability => ({
          key: `route:${key}`,
          kind: "route-doc",
          icon: defaultCapabilityIcon("route-doc"),
          title: key,
          description: `Read the current ${key} route graph, field schemas and verb input schemas from the host.`,
          needs: "nothing",
          effect: "query",
          mutates: false,
          principal: capabilityPrincipals(false),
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

/** DefaultVisible outranks EscalationVisible outranks ExpertOnly. A rank, never a filter. */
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
    // [Op(Finds = ...)] is the op's search vocabulary; without it "point at" or "highlight" never reach the op.
    ...(op.searchTerms?.length ? { finds: [...op.searchTerms] } : {}),
    needs: op.needs === "nothing" && !isTsOnlyOperationKey(op.key) ? "session" : op.needs,
    effect: mutates ? "command" : "query",
    mutates,
    principal: capabilityPrincipals(mutates, op.principal ?? nativePrincipals(op.actor)),
    input: parseSchema(op.requestSchemaJson),
    output: op.responseSchemaJson ? parseSchema(op.responseSchemaJson) : undefined,
    source: "catalog",
    rank: visibilityRank[op.visibility ?? "DefaultVisible"] ?? 0,
  };
}

/** A route that leases its view (`viewRoute`) gets one read and one set, both over the person's open page. */
function routeViewRows({ key: route, title, fields: admitted, builtin }: ViewRoute): Capability[] {
  const spec = builtin && routeAddress(builtin).agent;
  // An admitted route projects its keys from the admitted graph's agent policy; each settable key
  // is a value its admitted schema checks where the Place is saved (ADR 0030 rule 10).
  const settable = admitted && agentFields(admitted, "set").map(([key]) => key);
  const {
    policy,
    words,
    keys,
    fields,
    finds = [],
  } = settable
    ? {
        policy: "Read the view, then patch a key with a value of the kind the view shows.",
        words: undefined,
        keys: agentFields(admitted!).map(([key]) => key),
        fields: z.object(
          Object.fromEntries(settable.map((key) => [key, spec?.fields.shape[key] ?? z.json()])),
        ),
        finds: spec ? spec.finds : [],
      }
    : spec!; // `viewRoute` gives a route without admitted fields only for a builtin address.
  const sets = Object.keys(fields.shape);
  const lower = title.toLowerCase();
  return [
    {
      key: `route:${route}.view`,
      kind: "route-command",
      icon: defaultCapabilityIcon("route-command"),
      title: `${title} visible view`,
      description: `Read the ${title} page associated with this conversation in the person's browser: its keys (${keys.join(", ")}; settable: ${sets.join(", ")}) with their current values, the identity of what is shown, and the facts it derives. ${policy} Needs a window showing it; ${`route:${route}.set`} needs none. If two panes are open, pass an instance from the ambiguity result. No Revit read.`,
      finds: [lower, "visible", "page", ...finds],
      needs: "nothing",
      effect: "query",
      mutates: false,
      principal: capabilityPrincipals(false),
      input: z.toJSONSchema(z.object({ instance: z.uuid().optional() })) as Record<string, unknown>,
      source: "browser Page",
      rank: 2,
    },
    {
      key: `route:${route}.set`,
      kind: "route-command",
      icon: defaultCapabilityIcon("route-command"),
      title: `Set ${title} visible view`,
      description: `${policy} Opens or changes this tool's Place on a document in Pe itself; no browser window is needed, and a window showing this conversation draws the result. Omit place to open the tool on documentKey's document with the keys you pass: the newest Place there already holding them, else a new one seeded with them (a Place someone else is using is never changed this way). Pass place (from an earlier answer) to change that Place. With facing (tutorial or settings) a window shows the tool's Tutorial or its settings in front of it; facing alone sets nothing. Pass a nonempty subset of ${sets.join(", ")}${words ? ` or ${Object.keys(words.shape).join(", ")}` : ""}. The answer is Pe's saved Place, or why it was refused.`,
      finds: [lower, "filter", "visible", "page", ...finds],
      needs: "nothing",
      effect: "command",
      mutates: true,
      principal: capabilityPrincipals(true),
      input: z.toJSONSchema(
        z.object({
          place: z.uuid().optional(),
          facing: routeFacingSchema.optional(),
          ...fields.partial().shape,
          ...words?.partial().shape,
        }),
        // A field's value schema may refine or transform; Pea writes its input side.
        { io: "input", unrepresentable: "any" },
      ) as Record<string, unknown>,
      source: "browser Page",
      rank: 2,
    },
  ];
}

function routeRows(spec: RouteStateSpec<z.ZodType>): Capability[] {
  const scopeHint = "Read the current Work before editing it with its revision.";
  const needs = routeNeeds(spec);
  const read: Capability = {
    key: `route:${spec.route}`,
    kind: "route-doc",
    icon: defaultCapabilityIcon("route-doc"),
    title: spec.title,
    description: `Read the ${spec.title} document you co-edit with the user: current doc, revision, handle and host route graph with real field and verb input schemas. Pass input {schema: true} only when you need its JSON Schema. ${spec.description} ${scopeHint}`,
    needs,
    effect: "query",
    mutates: false,
    principal: capabilityPrincipals(false),
    input: z.toJSONSchema(z.object({ schema: z.boolean().optional() })) as Record<string, unknown>,
    source: "route registry",
    rank: 1,
  };
  const edit: Capability = {
    key: `route:${spec.route}.edit`,
    kind: "route-doc",
    icon: defaultCapabilityIcon("route-doc"),
    title: `${spec.title}: edit`,
    description: `Edit shared Work with expectedRevision from the read. Each cell holds one staged edit; either author may replace it and the last writer wins, shown with its author. Attribution and host evidence are host-owned. Omit value to delete an authored key. To take back your own edit, use route:${spec.route}.history, never a null or cleared value. ${spec.finds?.join(" ") ?? ""} ${scopeHint}`,
    finds: spec.finds ? [...spec.finds] : undefined,
    needs,
    effect: "command",
    mutates: true,
    principal: capabilityPrincipals(true),
    input: z.toJSONSchema(
      z.object({
        patches: z
          .array(z.object({ path: z.array(z.union([z.string(), z.number()])), value: z.unknown() }))
          .min(1)
          .optional(),
      }),
    ) as Record<string, unknown>,
    source: "route registry",
    rank: 0,
  };
  const history: Capability = {
    key: `route:${spec.route}.history`,
    kind: "route-doc",
    icon: defaultCapabilityIcon("route-doc"),
    title: `${spec.title}: undo or redo`,
    description: `Undo or redo your own last step through the host Timeline, the door the user's Undo uses for theirs: undo restores what your step changed (no null placeholders) as one new revision, and redo puts it back. It never takes the user's step. Refuses, writing nothing, when a Revit write already consumed the step, when its values changed elsewhere, or when you have no step left. ${scopeHint}`,
    finds: ["undo", "redo", "revert", "take back", "roll back edit"],
    needs,
    effect: "command",
    mutates: true,
    principal: capabilityPrincipals(true),
    input: z.toJSONSchema(z.object({ direction: z.enum(["undo", "redo"]) })) as Record<
      string,
      unknown
    >,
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
      // A script declared ReadOnly is a read: Revit rolls back whatever it changes, so pe_read runs it.
      const writes = reference.kind === "script" && entry.mode !== "ReadOnly";
      return {
        key: entry.key,
        kind: reference.kind,
        icon: icons?.get(entry.key) ?? defaultCapabilityIcon(reference.kind),
        title: entry.title,
        description:
          entry.description ||
          (reference.kind === "script"
            ? entry.mode === "ReadOnly"
              ? "Runs the admitted source ReadOnly through scripting.execute: a read, every change rolls back."
              : "Runs the admitted source through scripting.execute; ReadOnly rolls back changes."
            : reference.kind === "member"
              ? "Read or mention this member. It cannot execute."
              : "Read this Page's shared state or append events through pe_do."),
        needs: reference.kind === "script" ? "document" : "nothing",
        effect: writes ? "command" : "query",
        mutates: writes,
        principal: capabilityPrincipals(reference.kind === "script"),
        input: reference.kind === "script" ? podInputSchema : {},
        ...(entry.mode ? { mode: entry.mode } : {}),
        package: {
          id: pod.id,
          path: member.path,
          sha256: reference.kind === "script" ? scriptRevision(pod.members) : member.sha256,
        },
        projection: entry.projection,
        source: "packages",
        rank: 1,
      };
    });
}

/** What every door passes to a declared script, and nothing else (pods map, contract C1). */
const podInputSchema = z.toJSONSchema(
  z.object({
    input: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('What the script reads with Arg<T>("name"): one JSON object, at most 256 KiB.'),
    timeoutSeconds: z.number().int().min(1).max(3600).optional(),
  }),
) as Record<string, unknown>;

function skillRow(skill: SkillSnapshot): Capability {
  return {
    key: skill.key,
    kind: "skill",
    icon: defaultCapabilityIcon("skill"),
    title: skill.name,
    description: /^description:\s*(.+)$/m.exec(skill.content)?.[1]?.trim() ?? "",
    needs: "nothing",
    effect: "query",
    mutates: false,
    principal: capabilityPrincipals(false),
    input: {},
    source: "skills",
    package: skill.package,
    rank: 0,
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

/* ── live source ─────────────────────────────────────────────────────────── */
