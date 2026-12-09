import { serializeRouteQuery } from "@pe/agent-contracts";
import {
  browserAddress,
  followExternalAddress as rawFollowExternal,
  openSeparateWindow,
  reloadSystemAddress as rawReloadSystem,
  replaceBrowserStartupAddress as replaceStartupAddress,
} from "@pe/web-kernel/shell/browser-address";
import {
  defaultParseSearch,
  defaultStringifySearch,
  useRouter,
  type NavigateOptions,
  type RouterHistory,
} from "@tanstack/react-router";

export { browserAddress, openSeparateWindow, replaceStartupAddress };

export type AddressHistory = Pick<RouterHistory, "location" | "replace" | "push" | "subscribe">;

class VisitEnded extends Error {
  constructor() {
    super("The navigation visit ended before this step ran.");
    this.name = "VisitEnded";
  }
}

export interface Visit {
  current(): boolean;
  <T>(fn: () => T): T;
}

const generations = new WeakMap<object, number>();
const observed = new WeakSet<object>();

function bump(history: object) {
  generations.set(history, (generations.get(history) ?? 0) + 1);
}

function generationOf(history: AddressHistory): number {
  if (!observed.has(history)) {
    observed.add(history);
    history.subscribe(() => bump(history));
  }
  return generations.get(history) ?? 0;
}

function makeVisit(history: AddressHistory, gen: number): Visit {
  const current = () => generationOf(history) === gen;
  const run = (<T>(fn: () => T): T => {
    if (!current()) throw new VisitEnded();
    return fn();
  }) as Visit;
  run.current = current;
  return run;
}

export function captureVisit(history: AddressHistory): Visit {
  const gen = generationOf(history);
  return makeVisit(history, gen);
}

export function currentVisit(history: AddressHistory): Visit {
  return captureVisit(history);
}

export function requestAddress<T>(
  _history: AddressHistory,
  visit: Visit,
  action: () => T,
): T | undefined {
  if (!visit.current()) return undefined;
  return action();
}

export function followExternalAddress(visit: Visit, href: string) {
  if (visit.current()) rawFollowExternal(href);
}

export function reloadSystemAddress(visit?: Visit) {
  if (!visit || visit.current()) rawReloadSystem();
}

type AnyRouter = ReturnType<typeof useRouter>;

export const historyOf = (router: AnyRouter): RouterHistory => router.history;

export function correctAddress(
  history: AddressHistory,
  draft: (at: AddressHistory["location"]) => string | undefined,
) {
  const href = draft(history.location);
  if (href !== undefined) history.replace(href, history.location.state, { ignoreBlocker: true });
}

export type AddressOptions = Omit<NavigateOptions, "reloadDocument">;

export function navigateAddress(visit: Visit, router: AnyRouter, options: AddressOptions) {
  if (options.href && /^[\w+.-]+:|^\/\//.test(options.href))
    throw Error("Full-document destinations need an external link.");
  return requestAddress(historyOf(router), visit, () =>
    router.navigate({ ...options, reloadDocument: false }),
  );
}

function pressAddress(router: AnyRouter, options: AddressOptions) {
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
  return router.commitLocation(
    rawLocation(router, addressHref(pathname, query, hash), { state, replace, ignoreBlocker }),
  );
}

export function commitHref(visit: Visit, router: AnyRouter, href: string) {
  return requestAddress(historyOf(router), visit, () =>
    router.commitLocation(rawLocation(router, href)),
  );
}

function rawLocation(
  router: AnyRouter,
  href: string,
  { state, replace, ignoreBlocker }: CommitOptions = {},
): Parameters<AnyRouter["commitLocation"]>[0] {
  const { pathname, search, hash } = new URL(href, "http://app.invalid");
  return {
    href,
    publicHref: href,
    pathname,
    search: router.options.parseSearch(search),
    searchStr: search,
    hash: hash.slice(1),
    state: { ...state, __TSR_index: router.history.location.state.__TSR_index },
    external: false,
    replace,
    ignoreBlocker,
  };
}

export function addressHref(pathname: string, query: URLSearchParams, hash = "") {
  const text = serializeRouteQuery(query);
  return `${pathname}${text ? `?${text}` : ""}${hash}`;
}

export const rawQuery = (router: AnyRouter) => new URLSearchParams(router.history.location.search);

type CommitOptions = {
  state?: Record<string, unknown>;
  replace?: boolean;
  ignoreBlocker?: boolean;
  hash?: string;
};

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
