import type { Author } from "./author.ts";
export { canonicalRouteInput, isRecord } from "../canonical-input.ts";
export type RouteWriteKind = "error" | "refused" | "advisory" | "partial";

export type RouteRefusalCode = "stale_revision";

export type WorkAuthor = Author;

export type RouteRefusal = {
  ok: false;
  kind: RouteWriteKind;
  error: string;
  hint: string;
  code?: RouteRefusalCode;
  revision?: number;
};
