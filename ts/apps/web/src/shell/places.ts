import {
  appRouteByKey,
  placeSearch,
  type Place,
  type RegisteredPlace,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { subjectState } from "@pe/web-kernel/shell/subject";

const manifestByKey = new Map<string, (typeof routeManifest)[number]>(
  routeManifest.map((entry) => [entry.key, entry]),
);

/** Stages for multi-stage routes; single-stage routes have none. */
export function stagesOf(_route: string): readonly { id: string; word: string }[] {
  return [];
}

export function registeredPlace(_route: string): RegisteredPlace | undefined {
  return undefined;
}

export function tabTitle(tab: Pick<Place, "route" | "document" | "work" | "fields">) {
  const search = placeSearch(tab, registeredPlace(tab.route));
  const subject = subjectState(tab.route, Object.fromEntries(search)).label;
  const title = manifestByKey.get(tab.route)?.title ?? appRouteByKey(tab.route)?.title ?? tab.route;
  return `${title}${typeof subject === "string" && subject ? ` · ${subject}` : ""}`;
}
