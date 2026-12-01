import { z } from "zod";
import {
  appRouteByKey,
  focusSelectionSchema,
  placeField,
  placeSearch,
  routeOf,
  type Place,
  type RegisteredPlace,
} from "@pe/agent-contracts";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";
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

const pods = new WeakMap<TypedRoute, RegisteredPlace>();
/**
 * A Pod's Place fields as this window's registration declares them: each field's schema, its own
 * codec (else its type's), and whether the document owns it (its `target`). A builtin's are its
 * address row's, so it has none here.
 */
export function registeredPlace(route: string): RegisteredPlace | undefined {
  const typed = routeOf(route) ? null : publicRoutes.typed(route);
  if (!typed) return undefined;
  let held = pods.get(typed);
  if (!held) {
    const fields = Object.entries(typed.spec.fields).map(
      ([name, field]) => [name, placeField({ ...field, document: !!field.target })] as const,
    );
    const selected = placeField({ schema: focusSelectionSchema, document: true });
    held = { address: typed.data.address, place: { ...Object.fromEntries(fields), selected } };
    pods.set(typed, held);
  }
  return held;
}

export function tabTitle(tab: Pick<Place, "route" | "document" | "work" | "fields">) {
  const search = placeSearch(tab, registeredPlace(tab.route));
  const subject = subjectState(tab.route, Object.fromEntries(search)).label;
  return `${publicRoutes.declaration(tab.route)?.name ?? appRouteByKey(tab.route)?.title ?? tab.route}${typeof subject === "string" && subject ? ` · ${subject}` : ""}`;
}
