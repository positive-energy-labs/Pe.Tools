import { documentKeyCodec, encodeDocumentKeyForUrl } from "./document-key.ts";

/** How the window frames whichever Place it shows. */
const frameKeys = ["shell", "desk", "facing"] as const;
/** The recorded point the window views of the Place it shows. */
const pointKeys = ["at", "atInstance", "compare"] as const;
/**
 * Root keys that describe the window and never belong to a Place: which Place it shows (`place`),
 * how it frames it, and the recorded point it views. Stepping through history or turning the desk
 * never saves a Place. Every list of window keys derives from this one.
 */
export const windowKeys = ["place", ...frameKeys, ...pointKeys] as const;

export function withoutWindowKeys(search: URLSearchParams): URLSearchParams {
  const query = new URLSearchParams(search);
  for (const key of windowKeys) query.delete(key);
  return query;
}

/** The window's conversation and its fixture: root keys every move inside the window keeps. */
export const windowHeldKeys = ["thread", "fixture"] as const;

/**
 * The address of Place `id` (ADR 0063 rule 2): `?place=<id>` and the window's keys, no field. A
 * recorded point is a point of the Place it was viewed on, so a move to another Place leaves it
 * behind; an opener landing on its own Place (`point`) keeps the one it named.
 */
export function placeQuery(current: URLSearchParams, id: string, point = false): URLSearchParams {
  const next = new URLSearchParams({ place: id });
  for (const key of [...windowHeldKeys, ...frameKeys, ...(point ? pointKeys : [])]) {
    const value = current.get(key);
    if (value !== null) next.set(key, value);
  }
  return next;
}

/** Root keys a link carries beside any route's fields; no route declares one. */
export const carryKeys = ["thread", "target", "work", "fixture", "open"] as const;
export type Carry = Partial<Record<(typeof carryKeys)[number], string>>;

/** Shell keys carried by a Page redirect, separate from the authored Page query. */
export function routeCarry(query: Readonly<Record<string, string>>): Carry {
  const carry: Carry = {};
  for (const key of carryKeys) {
    const value =
      key === "target" ? documentKeyCodec.safeParse(query[key]).data : query[key]?.trim();
    if (value) carry[key] = value;
  }
  return carry;
}

export function serializeRouteQuery(query: URLSearchParams): string {
  const rest = new URLSearchParams(query);
  rest.delete("target");
  const target = documentKeyCodec.safeParse(query.get("target")).data;
  return [rest.toString(), target ? `target=${encodeDocumentKeyForUrl(target)}` : ""]
    .filter(Boolean)
    .join("&");
}
