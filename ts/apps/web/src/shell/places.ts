import { z } from "zod";
import { appRouteByKey, placeSearch, type Place } from "@pe/agent-contracts";
import { subjectState } from "@pe/web-kernel/shell/subject";
import { publicRoutes } from "#/route/route-discovery";

/** A tool's pages, in declared order, by their words. The browser's declaration (RouteGraphWire)
 * carries no `StageDecl.word`, so a page reads as its declared stage id in sentence case: never
 * the raw id. ponytail: sentence-cased ids; a route that needs other words declares them when the
 * wire carries `stages`. */
export function stagesOf(route: string): readonly { id: string; word: string }[] {
  const schema = publicRoutes.typed(route)?.spec.fields.stage?.schema;
  return (schema instanceof z.ZodEnum ? schema.options : [])
    .filter((id): id is string => typeof id === "string")
    .map((id) => ({ id, word: id.charAt(0).toUpperCase() + id.slice(1) }));
}

export function tabTitle(tab: Pick<Place, "route" | "document" | "work" | "fields">) {
  const subject = subjectState(tab.route, Object.fromEntries(placeSearch(tab))).label;
  return `${publicRoutes.declaration(tab.route)?.name ?? appRouteByKey(tab.route)?.title ?? tab.route}${typeof subject === "string" && subject ? ` · ${subject}` : ""}`;
}
