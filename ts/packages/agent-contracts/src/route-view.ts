import { z } from "zod";
import { routeAddress, routeViewRoutes, type RouteViewRoute } from "./route-address.ts";
import type { RouteGraphJson } from "./route-kernel-data.ts";

/**
 * The one codec a leased view crosses the browser/host boundary with: `write` the owner's Page as
 * the strings `RouteView.page` carries, `read` Pea's string patch back into the owner's values.
 * The builtin address's `agent` is one; an admitted route projects one from its graph's agent
 * fields through `bindings.codecs` (ADR 0030 rule 10). The host never decodes: it fences keys and
 * strings, and the Page owner's decode is the only decode.
 */
export interface ViewCodec {
  write(page: object): Record<string, string>;
  read(patch: Record<string, string>): object;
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
  /** The admitted route's Work: Pea's Work doors list it like any builtin's (ADR 0030 rule 1, V3). */
  work?: import("./route-state.ts").RouteStateSpec<import("zod").ZodType>;
}
/** A route that leases a view, as Pea discovers, opens and sets it. `builtin` names the builtin address. */
export interface ViewRoute extends Omit<AdmittedView, "fields" | "work"> {
  fields: AdmittedFields | null;
  builtin: RouteViewRoute | null;
}
/**
 * The one route-view identity authority (ADR 0030 rule 10): a builtin address with an `agent`
 * lease, or a live registration (`admitted`, from the admission owner) that opts a field in.
 * An unregistered key, and a registered Pod whose fields are all agent "none", lease nothing.
 */
export function viewRoute(route: string, admitted: AdmittedView | null): ViewRoute | null {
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
export const viewRoutes = (admitted: readonly AdmittedView[]): ViewRoute[] => [
  ...routeViewRoutes.map(
    (key) => viewRoute(key, admitted.find((each) => each.key === key) ?? null)!,
  ),
  ...admitted.flatMap((each) =>
    builtinViewRoute(each.key) ? [] : (viewRoute(each.key, each) ?? []),
  ),
];
/**
 * What an explicit open delivers: the registered address carrying the target and, for a builtin,
 * the subject (its lease patch, as `view.set` takes it), so the Place opens on it in one step. The
 * browser owner decodes. A registered Pod's link is its owner's bytes, so it opens on a target only.
 */
export function viewOpenLink(
  view: ViewRoute,
  target?: string,
  subject?: Record<string, string>,
): { ok: true; link: string } | { ok: false; error: string } {
  const carry = target ? `?target=${encodeURIComponent(target)}` : "";
  if (!subject) return { ok: true, link: `${view.address}${carry}` };
  if (!view.builtin)
    return { ok: false, error: `${view.key} opens on a target only; set its subject once mounted` };
  const address = routeAddress(view.builtin);
  const checked = address.agent.patch.safeParse(subject);
  if (!checked.success)
    return { ok: false, error: `${view.key} subject: ${checked.error.message}` };
  try {
    const page = address.agent.read(checked.data);
    return { ok: true, link: address.link(page, target ? { target } : undefined) };
  } catch (error) {
    // An agent-only key is not in a link; it is set once the view mounts.
    return {
      ok: false,
      error: `${view.key} subject: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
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
  /** The explicit open command this browser rendered; absent for ordinary human navigation. */
  openCommandId: z.uuid().optional(),
  surface: z.enum(["chat", "route"]),
  page: z.record(z.string(), z.string()),
  /** Identity of what is shown (reading, document, Work). A command's ack fails if it moves. */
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
 * An explicit open request. The host builds the link from the route's registered identity
 * (`viewOpenLink`), one path for builtins and Pods; the caller carries the target, a builtin's
 * subject, and the face to open it on.
 */
export const routeViewOpenSchema = z.strictObject({
  thread: z.string().min(1).max(256),
  target: z.string().max(8192).optional(),
  /** What the tool opens on, as its lease writes it (the `view.set` patch): a builtin only. */
  subject: z.record(z.string().max(128), z.string().max(8192)).optional(),
  facing: routeFacingSchema.optional(),
});
export type RouteViewOpen = z.infer<typeof routeViewOpenSchema>;
/** What the host delivers to the browser currently showing this conversation. Never persisted/replayed. */
export const routeViewOpenedSchema = z.strictObject({
  thread: z.string().min(1).max(256),
  link: z.string().startsWith("/").max(8192),
  /** The link carries an explicit subject. */
  subject: z.literal(true).optional(),
  facing: routeFacingSchema.optional(),
});
export type RouteViewOpenIntent = z.infer<typeof routeViewOpenedSchema> & {
  type: "route-view-open";
  route: RouteView["route"];
  commandId: string;
  acknowledge?: true;
};

export const routeViewSetSchema = z.strictObject({
  mountEpoch,
  thread: z.string().min(1),
  instance: z.uuid(),
  revision: z.number().int().nonnegative(),
  patch: z.record(z.string(), z.string()),
});
export type RouteViewSet = z.infer<typeof routeViewSetSchema>;
/** Why a mounted Page refused Pea's patch: the one list, which the web Page owner's refusals use too. */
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
const ackFence = {
  mountEpoch,
  instance: z.uuid(),
  commandId: z.uuid(),
  revision: z.number().int().nonnegative(),
};
/**
 * The browser's answer to one command. `rendered`: the patched Page rendered (the page and facts it
 * shows). `refused`: the Page owner refused the patch whole; `page` is the page it still shows, as
 * its codec writes it, and proves nothing moved. A refusal carries no facts: nothing rendered.
 */
export const routeViewAckSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("rendered"),
    ...ackFence,
    page: z.record(z.string(), z.string()),
    facts: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    ...ackFence,
    page: z.record(z.string(), z.string()),
    refusal: z.strictObject({
      code: z.enum(routeViewRefusalCodes),
      message: z.string().min(1).max(2000),
      detail: z.string().max(4000).optional(),
    }),
  }),
]);
export type RouteViewAck = z.infer<typeof routeViewAckSchema>;
