import {
  capabilityFamilyOf,
  capabilitySchema,
  defaultCapabilityIcon,
  isManualJEnabled,
  type Capability,
  type CapabilityIcon,
  type RouteStateSpec,
} from "@pe/host-contracts/agent";
import type { PackageProjection } from "./capability-projections.ts";

import { hostOpCatalog } from "@pe/host-contracts/catalog";
import type { HostOperationDefinition } from "@pe/host-contracts/contracts";
import { z } from "zod";
import { dynamicCapabilityProvider, opRow } from "./capability-projections.ts";
import { commands } from "./product-actions.generated.ts";
import { linkedCatalog } from "./product-catalog.generated.ts";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "./product-operations.generated.ts";
import type { SkillSnapshot } from "./skill-snapshot.ts";

type OpsCatalogEntry = HostOperationDefinition & {};

export interface CapabilitySources {
  ops: readonly Pick<OpsCatalogEntry, "key">[];
  availabilityKnown?: boolean;
  routes: readonly RouteStateSpec<z.ZodType>[];
  packages: readonly PackageProjection[];
  skills: readonly SkillSnapshot[];
  pages?: readonly Capability[];
  scriptIcons?: ReadonlyMap<string, CapabilityIcon>;
}

export type ScriptRevision = (members: PackageProjection["members"]) => string;

export function buildCapabilities(
  sources: CapabilitySources,
  scriptRevision: ScriptRevision,
): Capability[] {
  const generated = new Map<string, OpsCatalogEntry>(hostOpCatalog.map((op) => [op.key, op]));
  for (const op of tsOnlyOperationCatalog) generated.set(op.key, op);
  const manualJHidden = !isManualJEnabled();
  const hidden = new Set<string>([
    ...Object.values(commands).flatMap((command) =>
      "native" in command ? (command.native ?? []) : [],
    ),
    ...(manualJHidden ? ["loads.calculated"] : []),
  ]);
  const rows: Capability[] = [
    ...[...generated.values()]
      .filter((op) => !op.internal && !hidden.has(op.key) && !Object.hasOwn(commands, op.key))
      .map((op) => ({
        ...opRow(op),
        availability: {
          state:
            isTsOnlyOperationKey(op.key) || sources.ops.some((live) => live.key === op.key)
              ? ("available" as const)
              : sources.availabilityKnown
                ? ("unavailable" as const)
                : ("unknown" as const),
        },
      })),
    ...[...linkedCatalog().entries.values()].flatMap((entry): Capability[] => {
      const row = entry.discovery;
      if (!row || (manualJHidden && row.key === "op:loads.calculated")) return [];
      const kind = row.key.startsWith("route:") ? "route-command" : "op";
      return [
        {
          ...row,
          kind,
          icon: defaultCapabilityIcon(kind),
          needs: capabilitySchema.shape.needs.parse(row.needs),
          effect: row.effect === "command" ? "command" : "query",
          mutates: row.effect === "command",
          finds: row.finds ? [...row.finds] : undefined,
          source: "catalog",
          rank: 2,
        },
      ];
    }),
    ...dynamicCapabilityProvider(sources, scriptRevision),
  ];
  return rows.map((row) => {
    const family = capabilityFamilyOf(row.key);
    return family ? { ...row, family } : row;
  });
}
