import { appRouteByKey, placeSearch, type Place } from "@pe/host-contracts/agent";
import { subjectState } from "@pe/web-kernel/shell/subject";

export function tabTitle(tab: Pick<Place, "route" | "document" | "work" | "fields">) {
  const search = placeSearch(tab);
  const subject = subjectState(tab.route, Object.fromEntries(search)).label;
  const title = appRouteByKey(tab.route)?.title ?? tab.route;
  return `${title}${typeof subject === "string" && subject ? ` · ${subject}` : ""}`;
}
