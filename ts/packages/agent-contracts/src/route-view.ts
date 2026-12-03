import { z } from "zod";
import { jsonValue, type JsonValue } from "./places.ts";
import { placeOpenIdentitySchema } from "./shell-state.ts";
import {
  routeAddress,
  routeViewRoutes,
  type PlaceFieldTable,
  type RouteViewRoute,
} from "./route-address.ts";
import type { RouteGraphJson } from "./route-kernel-data.ts";

/**
 * How a leased view crosses the browser/host boundary: `write` the owner's Page as the values
 * `RouteView.page` carries. The builtin address's `agent` is one; an admitted route projects one
 * from its graph's agent fields (ADR 0030 rule 10).
 */
export interface ViewCodec {
  write(page: object): Record<string, JsonValue>;
}

/** An admitted graph's field table (the kernel graph, not the RouteGraph projection). */
export type AdmittedFields = RouteGraphJson["fields"];
/** An admitted route's attention keys: the fields whose agent policy is not "none" (opt-in). */
export const agentFields = (fields: AdmittedFields, policy?: "read" | "set") =>
  Object.entries(fields).filter(
    ([, field]) =>
      "agent" in field && field.agent !== "none" && (!policy || field.agent === policy),
  );

/** A builtin address that declares an `agent` lease, or null. */
export const builtinViewRoute = (route: string): RouteViewRoute | null =>
  routeViewRoutes.find((key) => key === route) ?? null;
/** One live registration as the workspace's admission owner projects it (read-only). */
export interface AdmittedView {
  key: string;
  title: string;
  address: string;
  fields: AdmittedFields;
  /** Its Place fields: each value's schema, link codec, default and owner (`canonicalPlace`). */
  place: PlaceFieldTable;
  /** The admitted route's Work: Pea's Work doors list it like any builtin's (ADR 0030 rule 1, V3). */
  work?: import("./route-state.ts").RouteStateSpec<import("zod").ZodType>;
}
/** A live registration as discovery reads it: no Place field table. */
export type AdmittedListing = Omit<AdmittedView, "place">;
/** A route that leases a view, as Pea discovers, opens and sets it. `builtin` names the builtin address. */
export interface ViewRoute extends Omit<AdmittedView, "fields" | "work" | "place"> {
  fields: AdmittedFields | null;
  builtin: RouteViewRoute | null;
}
/**
 * The one route-view identity authority (ADR 0030 rule 10): a builtin address with an `agent`
 * lease, or a live registration (`admitted`, from the admission owner) that opts a field in.
 * An unregistered key, and a registered Pod whose fields are all agent "none", lease nothing.
 */
export function viewRoute(
  route: string,
  admitted: Pick<AdmittedView, "key" | "title" | "address" | "fields"> | null,
): ViewRoute | null {
  const builtin = builtinViewRoute(route);
  if (builtin) {
    const { title, path } = routeAddress(builtin);
    return { key: builtin, title, address: path, fields: admitted?.fields ?? null, builtin };
  }
  return admitted?.key === route && agentFields(admitted.fields).length
    ? { ...admitted, builtin: null }
    : null;
}
/** Every leasing route once: builtin agent addresses, then registered opt-in admissions. */
export const viewRoutes = (admitted: readonly AdmittedListing[]): ViewRoute[] => [
  ...routeViewRoutes.map(
    (key) => viewRoute(key, admitted.find((each) => each.key === key) ?? null)!,
  ),
  ...admitted.flatMap((each) =>
    builtinViewRoute(each.key) ? [] : (viewRoute(each.key, each) ?? []),
  ),
];
/**
 * The fields an open puts a Place on: a builtin's subject, as values (the `view.set` patch). A
 * registered Pod's fields are its owner's, so it opens on a document only and its fields are set
 * once open.
 */
export function viewOpenFields(
  view: ViewRoute,
  subject?: Record<string, JsonValue>,
): { ok: true; fields?: Record<string, JsonValue> } | { ok: false; error: string } {
  if (!subject) return { ok: true };
  if (!view.builtin)
    return { ok: false, error: `${view.key} opens on a document only; set its fields once open` };
  const checked = routeAddress(view.builtin).agent.patch.safeParse(subject);
  return checked.success
    ? { ok: true, fields: checked.data }
    : { ok: false, error: `${view.key} subject: ${checked.error.message}` };
}

/**
 * Browser-owned Page state of one mounted, visible view. `page` holds exactly the agent keys.
 * `route` is a registered key, so its shape is checked here and its identity by `viewRoute` at the
 * one store that leases it; a builtin-only enum would refuse every registered Pod.
 */
export const routeViewMountSchema = z.strictObject({
  route: z.string().min(1).max(128),
  thread: z.string().min(1),
  instance: z.uuid(),
  surface: z.enum(["chat", "route"]),
  page: z.record(z.string(), jsonValue),
  /** Identity of what is shown (reading, document, Work). */
  context: z.record(z.string(), z.unknown()),
  /** What the shown page derives (counts, rule help, group ids). Read-only for Pea. */
  facts: z.record(z.string(), z.unknown()),
});
export type RouteViewMount = z.infer<typeof routeViewMountSchema>;
const mountEpoch = z.uuid();
export const routeViewSchema = routeViewMountSchema.extend({ mountEpoch });
export type RouteView = z.infer<typeof routeViewSchema>;
export const routeViewSnapshotSchema = routeViewSchema.extend({
  revision: z.number().int().positive(),
});

/** A tool's face other than the tool: its Tutorial or its own settings. In the browser it is the
 *  window key `?facing=` (`windowKeys`), so it is never part of a Place's link. */
export const routeFacingSchema = z.enum(["tutorial", "settings"]);
export type RouteFacing = z.infer<typeof routeFacingSchema>;

/**
 * Pea's open: the host opens the Place (`open-place`: the newest Place on this route and document,
 * else a new one, on `subject` when given) and answers with it. No window is needed; a window
 * showing this conversation is then told which Place to show.
 */
export const routeViewOpenSchema = placeOpenIdentitySchema.extend({
  thread: z.string().min(1).max(256),
  target: z.string().max(8192).optional(),
  /** What the tool opens on, as values (the `view.set` patch): a builtin only. */
  subject: z.record(z.string().max(128), jsonValue).optional(),
  facing: routeFacingSchema.optional(),
});
export type RouteViewOpen = z.infer<typeof routeViewOpenSchema>;
/** What the host tells a window showing this conversation: the Place it opened. Never persisted. */
export const routeViewOpenedSchema = z.strictObject({
  thread: z.string().min(1).max(256),
  place: z.uuid(),
  facing: routeFacingSchema.optional(),
});
export type RouteViewOpenIntent = z.infer<typeof routeViewOpenedSchema> & {
  type: "route-view-open";
  route: RouteView["route"];
};

/** Pea's field change on Place `place`, each key its value: the host saves it (`patch-place`) and answers. */
export const routeViewSetSchema = z.strictObject({
  thread: z.string().min(1),
  place: z.uuid(),
  patch: z.record(z.string().max(128), jsonValue),
});
export type RouteViewSet = z.infer<typeof routeViewSetSchema>;
/** Why a Page refused a move: the one list a Page owner's refusals use. */
export const routeViewRefusalCodes = [
  "not-ready",
  "no-target",
  "busy",
  "stale-revision",
  "conflict",
  "partial",
  "unknown",
  "failed",
] as const;
export type RouteViewRefusalCode = (typeof routeViewRefusalCodes)[number];
