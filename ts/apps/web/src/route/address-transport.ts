import { serializeRouteQuery } from "@pe/agent-contracts";
import { reloadSystemAddress } from "@pe/web-kernel/shell/browser-address";
import {
  defaultParseSearch,
  defaultStringifySearch,
  type NavigateOptions,
  useRouter,
} from "@tanstack/react-router";
import {
  requestAddress,
  captureVisit,
  type AddressHistory,
  type Visit,
} from "#/shell/router-entry-history";
export {
  captureVisit,
  currentVisit,
  VisitEnded,
  type Visit,
  type AddressHistory,
} from "#/shell/router-entry-history";

type AnyRouter = ReturnType<typeof useRouter>;

export { browserAddress, reloadSystemAddress } from "@pe/web-kernel/shell/browser-address";
export const openSeparateWindow = (href: string, ...features: [features?: string]) =>
  window.open(href, "_blank", ...features);

export const historyOf = (router: AnyRouter): AddressHistory => router.history;
export function traverseAddress(router: AnyRouter, direction: "back" | "forward") {
  captureVisit(historyOf(router));
  router.history[direction]();
}

export function replaceAddress(visit: Visit, history: AddressHistory, href: string, state: object) {
  requestAddress(history, visit, () => (history as AnyRouter["history"]).replace(href, state));
}

export function replaceStartupAddress(href: string | URL, history?: AddressHistory) {
  if (history)
    (history as AnyRouter["history"]).replace(String(href), history.location.state, {
      ignoreBlocker: true,
    });
  else window.history.replaceState(window.history.state, "", href);
}

export const followExternalAddress = (visit: Visit, href: string) =>
  visit(() => window.location.assign(href));
export const reloadAddress = (visit: Visit) => visit(reloadSystemAddress);

export type AddressOptions = Omit<NavigateOptions, "reloadDocument">;

export function navigateAddress(visit: Visit, router: AnyRouter, options: AddressOptions) {
  if (options.href && /^[\w+.-]+:|^\/\//.test(options.href))
    throw Error("Full-document destinations need an external link.");
  return requestAddress(historyOf(router), visit, () =>
    router.navigate({ ...options, reloadDocument: false } as never),
  );
}

export const restoreTrayAddress = (router: AnyRouter, href: string) =>
  router.navigate({ href, replace: true, ignoreBlocker: true });

/** For immediate handlers that do not perform asynchronous work before navigating. */
export function pressAddress(router: AnyRouter, options: AddressOptions) {
  return navigateAddress(captureVisit(historyOf(router)), router, options);
}

export function useAddressVisit() {
  const router = useRouter();
  return () => captureVisit(historyOf(router));
}

export function useAddressPress() {
  const router = useRouter();
  return (options: AddressOptions) => pressAddress(router, options);
}

/**
 * Commit an already-encoded address: its query reaches history as these bytes. The router's
 * parse/stringify pair is not an inverse for codec text (`%22glass%22` parses to `glass` and is
 * written back unquoted), so a codec link never crosses `navigate({search})`, and the current
 * query is read from `rawQuery`, never from `location.searchStr` (that is the re-stringified copy).
 */
export function commitAddress(
  visit: Visit,
  router: AnyRouter,
  pathname: string,
  query: URLSearchParams,
  options?: CommitOptions,
) {
  return requestAddress(historyOf(router), visit, () => commit(router, pathname, query, options));
}

export function commitClosedPlaceAddress(
  router: AnyRouter,
  pathname: string,
  query: URLSearchParams,
  options?: CommitOptions,
) {
  return commit(router, pathname, query, options);
}

function commit(
  router: AnyRouter,
  pathname: string,
  query: URLSearchParams,
  { state, replace = false, ignoreBlocker = false, hash = "" }: CommitOptions = {},
) {
  const href = addressHref(pathname, query, hash);
  return router.commitLocation({
    href,
    publicHref: href,
    state: { ...state },
    replace,
    ignoreBlocker,
  } as never);
}
/** Commit an address `addressHref` wrote, byte for byte: a prose link opens what it shows. */
export function commitHref(visit: Visit, router: AnyRouter, href: string) {
  return requestAddress(historyOf(router), visit, () =>
    router.commitLocation({ href, publicHref: href, state: {} } as never),
  );
}
/** The href `commitAddress` hands history for these bytes. */
export function addressHref(pathname: string, query: URLSearchParams, hash = "") {
  const text = serializeRouteQuery(query);
  return `${pathname}${text ? `?${text}` : ""}${hash}`;
}
/** The current address's query as history holds it. */
export const rawQuery = (router: AnyRouter) => new URLSearchParams(router.history.location.search);
type CommitOptions = {
  state?: Record<string, unknown>;
  replace?: boolean;
  ignoreBlocker?: boolean;
  hash?: string;
};

/**
 * Preserve the SDK key verbatim through the router's generic search codec. The query parser
 * unescapes it once. Router navigation writes exactly one encoded component.
 */
export const searchCodec = {
  parseSearch: (text: string) => {
    const target = new URLSearchParams(text).get("target");
    return { ...defaultParseSearch(text), ...(target === null ? {} : { target }) };
  },
  stringifySearch: (search: Record<string, unknown>) => {
    const parts = Object.entries(search).flatMap(([key, value]) =>
      key === "target"
        ? serializeRouteQuery(new URLSearchParams(typeof value === "string" ? [[key, value]] : []))
        : defaultStringifySearch({ [key]: value }).slice(1),
    );
    const query = parts.filter(Boolean).join("&");
    return query ? `?${query}` : "";
  },
};
