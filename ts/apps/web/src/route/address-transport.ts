import { serializeRouteQuery } from "@pe/agent-contracts";
import {
  defaultParseSearch,
  defaultStringifySearch,
  type RouterHistory,
  type useRouter,
} from "@tanstack/react-router";

type AnyRouter = ReturnType<typeof useRouter>;

/** A correction owned by browser or host state, independent of a person's action. */
export function systemAddressWrite<T>(write: () => T): T {
  return write();
}

export type Visit = (<T>(action: () => T) => T) & { current(): boolean };

export class VisitEnded extends Error {}

/** Capture before waiting or enqueueing. Back and Forward start new visits to existing entries. */
export function captureVisit(
  history: Pick<RouterHistory, "location"> | { readonly location: string },
): Visit {
  const origin = history.location;
  const current = () => history.location === origin;
  return Object.assign(
    <T>(action: () => T) => {
      if (!current()) throw new VisitEnded();
      return action();
    },
    { current },
  );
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
  return visit(() => commit(router, pathname, query, options));
}

export function commitSystemAddress(
  router: AnyRouter,
  pathname: string,
  query: URLSearchParams,
  options?: CommitOptions,
) {
  return systemAddressWrite(() => commit(router, pathname, query, options));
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
