import { z } from "zod";
import { jsonValue } from "./places.ts";
import { routeViewRoutes, type RouteViewRoute } from "./route-address.ts";
import { placeOpenIdentitySchema } from "./shell-state.ts";

/** A builtin address that declares an `agent` lease, or null. */
export const builtinViewRoute = (route: string): RouteViewRoute | null =>
  routeViewRoutes.find((key) => key === route) ?? null;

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
  /** What the tool opens on, as values (the `view.set` patch). */
  subject: z.record(z.string().max(128), jsonValue).optional(),
  facing: routeFacingSchema.optional(),
});
/** Pea's field change on Place `place`, each key its value: the host saves it (`patch-place`) and answers. */
export const routeViewSetSchema = z.strictObject({
  thread: z.string().min(1),
  place: z.uuid(),
  patch: z.record(z.string().max(128), jsonValue),
});

/** Why a Page refused a move: the one list a Page owner's refusals use. */
const routeViewRefusalCodes = [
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
