import { documentKeyCodec, encodeDocumentKeyForUrl } from "./document-key.ts";

const frameKeys = ["shell", "desk", "facing"] as const;
const pointKeys = ["at", "atInstance", "compare"] as const;
export const windowKeys = ["place", ...frameKeys, ...pointKeys] as const;

export function withoutWindowKeys(search: URLSearchParams): URLSearchParams {
  const query = new URLSearchParams(search);
  for (const key of windowKeys) query.delete(key);
  return query;
}

export const windowHeldKeys = ["thread", "fixture"] as const;

export function placeQuery(current: URLSearchParams, id: string, point = false): URLSearchParams {
  const next = new URLSearchParams({ place: id });
  for (const key of [...windowHeldKeys, ...frameKeys, ...(point ? pointKeys : [])]) {
    const value = current.get(key);
    if (value !== null) next.set(key, value);
  }
  return next;
}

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
