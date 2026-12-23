import { z } from "zod";
import { jsonValue } from "./places.ts";
import { routeViewRoutes, type RouteViewRoute } from "./route-address.ts";
import { placeOpenIdentitySchema } from "./shell-state.ts";

export const builtinViewRoute = (route: string): RouteViewRoute | null =>
  routeViewRoutes.find((key) => key === route) ?? null;

export const routeFacingSchema = z.enum(["tutorial", "settings"]);
export type RouteFacing = z.infer<typeof routeFacingSchema>;

export const routeViewOpenSchema = placeOpenIdentitySchema.extend({
  thread: z.string().min(1).max(256),
  target: z.string().max(8192).optional(),
  subject: z.record(z.string().max(128), jsonValue).optional(),
  facing: routeFacingSchema.optional(),
});
export const routeViewSetSchema = z.strictObject({
  thread: z.string().min(1),
  place: z.uuid(),
  patch: z.record(z.string().max(128), jsonValue),
});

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
