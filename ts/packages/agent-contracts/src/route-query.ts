import { documentKeyCodec, encodeDocumentKeyForUrl } from "./document-key.ts";

/**
 * Root keys that describe the window and never belong to a Place: which Place it shows (`place`),
 * how it frames it, and the recorded point it views (`at`, `atInstance`, `compare`). Stepping
 * through history or turning the desk never saves a Place.
 */
export const windowKeys = [
  "place",
  "shell",
  "desk",
  "facing",
  "at",
  "atInstance",
  "compare",
] as const;

export function withoutWindowKeys(search: URLSearchParams): URLSearchParams {
  const query = new URLSearchParams(search);
  for (const key of windowKeys) query.delete(key);
  return query;
}

/** Root keys a link carries beside any route's fields; no route declares one. */
export const carryKeys = ["thread", "target", "work", "fixture", "open"] as const;
export type Carry = Partial<Record<(typeof carryKeys)[number], string>>;
export function serializeRouteQuery(query: URLSearchParams): string {
  const rest = new URLSearchParams(query);
  rest.delete("target");
  const target = documentKeyCodec.safeParse(query.get("target")).data;
  return [rest.toString(), target ? `target=${encodeDocumentKeyForUrl(target)}` : ""]
    .filter(Boolean)
    .join("&");
}
