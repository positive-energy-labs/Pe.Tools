import { serializeRouteQuery } from "@pe/agent-contracts";
import {
  defaultParseSearch,
  defaultStringifySearch,
  type NavigateOptions,
  useRouter,
} from "@tanstack/react-router";
import {
  requestAddress,
  captureVisit,
  repairAddress,
  reloadSystemAddress,
  type AddressHistory,
  type Visit,
} from "@pe/web-kernel/shell/browser-address";
export {
  captureVisit,
  currentVisit,
  VisitEnded,
  type Visit,
  type AddressHistory,
  browserAddress,
  followExternalAddress,
  openSeparateWindow,
  reloadSystemAddress,
  replaceBrowserStartupAddress as replaceStartupAddress,
} from "@pe/web-kernel/shell/browser-address";

type AnyRouter = ReturnType<typeof useRouter>;

export const historyOf = (router: AnyRouter): AddressHistory => router.history;
export function traverseAddress(router: AnyRouter, direction: "back" | "forward") {
  router.history[direction]();
}

export function replaceAddress(visit: Visit, history: AddressHistory, href: string, state: object) {
  requestAddress(history, visit, () => (history as AnyRouter["history"]).replace(href, state));
}

export function correctAddress(
  history: AddressHistory,
  draft: (at: AddressHistory["location"]) => string | undefined,
) {
  repairAddress(history, (at) => {
    const href = draft(at);
    if (href !== undefined) return { href, state: at.state, ignoreBlocker: true };
  });
}

export const reloadAddress = (visit: Visit) => reloadSystemAddress(visit);

export type AddressOptions = Omit<NavigateOptions, "reloadDocument">;

export function navigateAddress(visit: Visit, router: AnyRouter, options: AddressOptions) {
  if (options.href && /^[\w+.-]+:|^\/\//.test(options.href))
    throw Error("Full-document destinations need an external link.");
  return requestAddress(historyOf(router), visit, () =>
    router.navigate({ ...options, reloadDocument: false } as never),
  );
}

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
