import type { Caller } from "@pe/agent-contracts";
import { OPAQUE_ORIGIN, PAGE_LOAD_HEADER, pageLoadOf, pageRoot } from "./control.ts";

/** A Page's own static file: what a module script or stylesheet it imports reads, with no token. */
const PAGE_ASSET =
  /^\/pages\/[^/]+\/(?:[^/]+\/)*[^/]+\.(?:m?js|css|json|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm|txt|csv)$/i;

export const pageAssetAddress = (path: string) =>
  /^(\/pages\/[^/]+)\/~assets\/([\w-]{32})\/(.+)$/.exec(path);

/**
 * An opaque origin this host admits (ADR 0062): a live Page load this host minted, or a plain read
 * of a Page's static file. Any other opaque origin is another site's sandbox. Either way the caller
 * is the Page or anonymous, never the person (`callerOf`).
 */
export function opaqueAdmitted(
  headers: Readonly<Record<string, string | undefined>>,
  path: string,
  method: string,
) {
  if (headers.origin !== OPAQUE_ORIGIN) return false;
  if (pageLoadOf(headers[PAGE_LOAD_HEADER])) return true;
  const pathname = new URL(path, "http://127.0.0.1").pathname;
  return method === "GET" && (pageAssetAddress(pathname) !== null || PAGE_ASSET.test(pathname));
}

/**
 * ADR 0062 rule 3: a load names its Page only on that Page's own paths. Anywhere else (`/call`,
 * `/pe/resources`, another Page) the request is refused, never read as that Page or as no one.
 * Answers the refusal's detail, or null when the caller holds no load or is on its own Page.
 */
export function loadOffItsPage(caller: Caller, pathname: string): string | null {
  if (caller.kind !== "page" || !caller.load) return null;
  const root = pageRoot(caller.page);
  return pathname === root || pathname.startsWith(`${root}/`)
    ? null
    : `This request carries the load of ${caller.page}, which works only under ${root}/.`;
}

/** What a sandboxed Page may read across its opaque origin: never with credentials. */
export const pageCors: Readonly<Record<string, string>> = {
  "access-control-allow-origin": OPAQUE_ORIGIN,
  "access-control-expose-headers": "*",
  vary: "origin",
};

/**
 * A sandboxed Page's preflight (ADR 0062). It grants nothing: the request itself is admitted
 * afterwards, and only as the Page or anonymous. No credentials are allowed, so the wildcards hold.
 */
export const pagePreflight: Readonly<Record<string, string>> = {
  ...pageCors,
  "access-control-allow-methods": "*",
  "access-control-allow-headers": "*",
  "access-control-max-age": "600",
};
