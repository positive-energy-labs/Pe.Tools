import { PE_SIGN_IN_PATH } from "@pe/host-contracts/contracts";

/**
 * The one request-path normalizer for the plugin's claim (`plugin.ts`) and request admission
 * (`request-identity.ts`): what Pe claims is exactly what Pe admits and routes. Decodes once,
 * turns backslashes into slashes, collapses repeated slashes and resolves dot segments, so
 * `/pe/../api/auth/session` is `/api/auth/session` (T3's) and never `/pe/...` (ours).
 * Null when the target is not an origin-form path, cannot be decoded, or carries an encoded
 * slash (`%2F`/`%5C`): decoding one here would split a segment that the router (which matches
 * the raw segment) keeps whole, so admission would judge a different route than the one served.
 */
export function normalizePePath(rawUrl: string | undefined): string | null {
  if (!rawUrl?.startsWith("/")) return null;
  const raw = rawUrl.split(/[?#]/, 1)[0]!;
  if (/%(2f|5c)/i.test(raw)) return null;
  const flat = (path: string) => path.replaceAll("\\", "/").replace(/\/{2,}/g, "/");
  try {
    const parsed = new URL(flat(raw), "http://pe.invalid").pathname;
    // A decoded `?` or `#` stays part of the path, never a query the second parse would drop.
    const decoded = flat(decodeURIComponent(parsed)).replace(/[?#]/g, encodeURIComponent);
    const path = new URL(decoded, "http://pe.invalid").pathname;
    return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  } catch {
    return null;
  }
}

/** Where Pe's sign-in door (plugin.ts) lands when `next` names nothing: T3's embedded conversation. */
const T3_EMBED_PATH = "/_t3/?embed=pea";

/** Where the door lands: only a same-origin path, never a URL another site chose. */
export function signInNext(rawNext: string | null): string {
  if (!rawNext?.startsWith("/")) return T3_EMBED_PATH;
  let url: URL;
  try {
    url = new URL(rawNext, "http://pe.invalid");
  } catch {
    return T3_EMBED_PATH;
  }
  // `//site` and `/\site` resolve to another origin: never a landing.
  if (url.origin !== "http://pe.invalid" || normalizePePath(url.pathname) === PE_SIGN_IN_PATH)
    return T3_EMBED_PATH;
  return `${url.pathname}${url.search}`;
}

export const signInLocation = (next: string) =>
  `${PE_SIGN_IN_PATH}?next=${encodeURIComponent(signInNext(next))}`;
