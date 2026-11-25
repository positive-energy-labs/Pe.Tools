import { createElement, lazy } from "react";
import { publicRoutes, typedWorkCells } from "../route/route-discovery";
import { routeRegistry, type WebRoute } from "../route/registry";
import { bindRouteLease, contributionLeases, type ContributionLease } from "./contributions";

/**
 * Entry-only builtin lease bootstrap. This module reads route/registry.ts
 * (whose eager closure JSON glob must never enter a route closure), so
 * route bodies must never import it; they import the pure lease surface
 * from ./contributions instead. Importers: routes/__root.tsx and the
 * executable lookups in the router/dock/machine entry layer.
 */

const HostedTypedRoute = lazy(() =>
  import("./typed-shell").then((m) => ({ default: m.HostedTypedRoute })),
);

/** A colocated typed route declaration admitted through a lease (MAP's S6 contract name). */
export type RouteContribution = WebRoute;

const liveRoutes = new Map<string, { lease: ContributionLease; row: RouteContribution }>();

/**
 * Admit one typed route declaration (builtin or verified Pod) through a
 * lease: the publicRoutes registration is the lease's published effect and
 * its withdrawal is owned by the lease, never discarded by the caller.
 */
export function acquireRouteContribution(row: RouteContribution): ContributionLease {
  const typed = row.module;
  const key = typed.data.key;
  const lease = contributionLeases.acquire(key, row);
  lease.loaded();
  const published = lease.publish(() =>
    publicRoutes.register({
      manifest: typed.data,
      typed,
      ...(typed.spec.edits
        ? {
            work: {
              route: key,
              schema: typed.spec.edits.work.schema,
              ...(typed.spec.edits.key ? { memberKey: true as const } : {}),
              cells: typedWorkCells(typed),
              workFields: typed.data.workFields,
              admission: { routeKey: key, fingerprint: row.fingerprint },
            },
          }
        : {}),
      hosted: (props) =>
        createElement(HostedTypedRoute, { module: typed, fingerprint: row.fingerprint, ...props }),
    }),
  );
  if (!published) throw Error(`Route ${key} could not publish its contribution lease`);
  liveRoutes.set(key, { lease, row });
  bindRouteLease(key, lease);
  return lease;
}

/** Retire one route's lease; its discovery registration withdraws with it. */
export function retireRouteContribution(key: string): void {
  liveRoutes.get(key)?.lease.retire();
}

/** Register every builtin declaration; one refused builtin is logged and the rest still boot. */
export function registerBuiltinContributions(): void {
  for (const row of Object.values(routeRegistry)) {
    if (liveRoutes.get(row.key)?.lease.state() === "active") continue;
    try {
      acquireRouteContribution(row);
    } catch (error) {
      console.error("Builtin discovery refused", error);
    }
  }
}

/** The leased (executable) route row for a key, or undefined once retired. */
export const leasedRoute = (key: string): RouteContribution | undefined => {
  const live = liveRoutes.get(key);
  return live && contributionLeases.executable(key) === live.lease ? live.row : undefined;
};

/** The leased (executable) route row declared at `address`, or undefined. */
export const leasedRouteAt = (address: string): RouteContribution | undefined => {
  for (const { lease, row } of liveRoutes.values()) {
    const { address: path, directory } = row.module.data;
    if (
      path === address &&
      lease.state() === "active" &&
      Object.values(directory.surfaces).some(Boolean)
    )
      return row;
  }
  return undefined;
};
