import { PE_SIGN_IN_PATH } from "@pe/host-contracts/contracts";

export function normalizePePath(rawUrl: string | undefined): string | null {
  if (!rawUrl?.startsWith("/")) return null;
  const raw = rawUrl.split(/[?#]/, 1)[0]!;
  if (/%(2f|5c)/i.test(raw)) return null;
  const flat = (path: string) => path.replaceAll("\\", "/").replace(/\/{2,}/g, "/");
  try {
    const parsed = new URL(flat(raw), "http://pe.invalid").pathname;
    const decoded = flat(decodeURIComponent(parsed)).replace(/[?#]/g, encodeURIComponent);
    const path = new URL(decoded, "http://pe.invalid").pathname;
    return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  } catch {
    return null;
  }
}

const T3_EMBED_PATH = "/_t3/?embed=pea";

export function signInNext(rawNext: string | null): string {
  if (!rawNext?.startsWith("/")) return T3_EMBED_PATH;
  let url: URL;
  try {
    url = new URL(rawNext, "http://pe.invalid");
  } catch {
    return T3_EMBED_PATH;
  }
  if (url.origin !== "http://pe.invalid" || normalizePePath(url.pathname) === PE_SIGN_IN_PATH)
    return T3_EMBED_PATH;
  return `${url.pathname}${url.search}`;
}
