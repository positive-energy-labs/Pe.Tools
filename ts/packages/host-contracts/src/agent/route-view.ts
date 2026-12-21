import { z } from "zod";
import { jsonValue } from "./places.ts";
import {
  routeAddress,
  routeViewRoutes,
  type PlaceFieldTable,
  type RouteViewRoute,
} from "./route-address.ts";
import { placeOpenIdentitySchema } from "./shell-state.ts";

type AdmittedFields = Readonly<
  Record<
    string,
    { readonly role: string; readonly agent?: "read" | "set" | "none" } & Record<string, unknown>
  >
>;
export const agentFields = (fields: AdmittedFields, policy?: "read" | "set") =>
  Object.entries(fields).filter(
    ([, field]) =>
      "agent" in field && field.agent !== "none" && (!policy || field.agent === policy),
  );

export const builtinViewRoute = (route: string): RouteViewRoute | null =>
  routeViewRoutes.find((key) => key === route) ?? null;
export interface AdmittedView {
  key: string;
  title: string;
  address: string;
  fields: AdmittedFields;
  place: PlaceFieldTable;
  work?: import("./route-state.ts").RouteStateSpec<import("zod").ZodType>;
}
export interface ViewRoute extends Omit<AdmittedView, "fields" | "work" | "place"> {
  fields: AdmittedFields | null;
  builtin: RouteViewRoute | null;
}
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
