import {
  defaultCapabilityIcon,
  isDoToolRoute,
  packageProjectionSchema,
  parseContributionKey,
  type Capability,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { z } from "zod";

import type { SkillSnapshot } from "./skill-snapshot.ts";

export type PackageProjection = z.infer<typeof packageProjectionSchema>;

export interface PageSources {
  packages: readonly PackageProjection[];
  skills: readonly SkillSnapshot[];
  pages?: readonly Capability[];
  scriptIcons?: ReadonlyMap<string, Capability["icon"]>;
}
type ScriptRevision = (members: PackageProjection["members"]) => string;
const routeOpenKey = (tool: string) => `route:${tool}.open` as const;
export function pageEntries(sources: PageSources, scriptRevision: ScriptRevision): Capability[] {
  return [
    ...routeManifest.filter(isDoToolRoute).map(
      (route): Capability => ({
        key: routeOpenKey(route.key),
        kind: "tool",
        icon: { glyph: route.icon },
        title: `Open the ${route.title} page`,
        description: route.blurb,
        finds: [...route.aliases],
        needs: route.needs === "project" ? "project-document" : "nothing",
        effect: "command",
        mutates: false,
        input: {},
        source: "route directory",
        rank: 1,
      }),
    ),
    ...sources.packages.flatMap((pod) => packageRows(pod, sources.scriptIcons, scriptRevision)),
    ...sources.skills.map(skillRow),
    ...(sources.pages ?? []),
  ];
}

function packageRows(
  pod: PackageProjection,
  icons: PageSources["scriptIcons"],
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
                : "Read this Page's shared state or append events through the Page."),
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

export function skillRow(skill: SkillSnapshot): Capability {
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
