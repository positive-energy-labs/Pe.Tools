import {
  capabilityPrincipals,
  capabilitySchema,
  defaultCapabilityIcon,
  type AdmittedView,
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

/** A live registration as discovery reads it: no Place field table. */
export type AdmittedListing = Omit<AdmittedView, "place">;

type OpsCatalogEntry = HostOperationDefinition & {
  principal?: readonly import("@pe/host-contracts/agent").Principal[];
};

export interface CapabilitySources {
  ops: readonly Pick<OpsCatalogEntry, "key">[];
  availabilityKnown?: boolean;
  routes: readonly RouteStateSpec<z.ZodType>[];
  packages: readonly PackageProjection[];
  skills: readonly SkillSnapshot[];
  pages?: readonly Capability[];
  scriptIcons?: ReadonlyMap<string, CapabilityIcon>;
  /** Agent policy of an admitted route's fields (the host workspace's admission), else null. */
  /** Live registrations from the workspace's admission owner; withdrawn routes are absent. */
  admittedRoutes?: () => readonly AdmittedListing[];
}

/** Pure projection, ordered by compiled operations/routes, packaged content and scratch Pages. */
export type ScriptRevision = (members: PackageProjection["members"]) => string;

export function buildCapabilities(
  sources: CapabilitySources,
  scriptRevision: ScriptRevision,
): Capability[] {
  const generated = new Map<string, OpsCatalogEntry>(hostOpCatalog.map((op) => [op.key, op]));
  for (const op of tsOnlyOperationCatalog) generated.set(op.key, op);
  const hidden = new Set(
    Object.values(commands).flatMap((command) =>
      "native" in command ? (command.native ?? []) : [],
    ),
  );
  return [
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
      if (!row) return [];
      const kind = row.key.startsWith("route:") ? "route-command" : "op";
      return [
        {
          ...row,
          kind,
          icon: defaultCapabilityIcon(kind),
          needs: capabilitySchema.shape.needs.parse(row.needs),
          effect: row.effect === "command" ? "command" : "query",
          mutates: row.effect === "command",
          principal: row.principal ? [...row.principal] : capabilityPrincipals(false),
          finds: row.finds ? [...row.finds] : undefined,
          source: "catalog",
          rank: 2,
        },
      ];
    }),
    ...dynamicCapabilityProvider(sources, scriptRevision),
  ];
}
