import { appRouteByKey, placeSearch, type Place } from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { subjectState } from "@pe/web-kernel/shell/subject";

const manifestByKey = new Map<string, (typeof routeManifest)[number]>(
  routeManifest.map((entry) => [entry.key, entry]),
);

export function tabTitle(tab: Pick<Place, "route" | "document" | "work" | "fields">) {
  const search = placeSearch(tab);
  const subject = subjectState(tab.route, Object.fromEntries(search)).label;
  const title = manifestByKey.get(tab.route)?.title ?? appRouteByKey(tab.route)?.title ?? tab.route;
  return `${title}${typeof subject === "string" && subject ? ` · ${subject}` : ""}`;
}
