import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { deepEqual, useRouter } from "@tanstack/react-router";
import { routeAddress, type Carry, type RouteKey, type UrlPage } from "@pe/host-contracts/agent";
import { browserAddress, browserHasDocument } from "./browser-address";

type Disposable = { dispose(): void };

export interface RouteActivityScope {
  pathname: string;
  search: Record<string, unknown>;
  readonly current: () => boolean;
  retain(owner: Disposable): void;
  retire(owner: Disposable): void;
}

export const RouteActivity = createContext<RouteActivityScope | null>(null);
export const useRouteActivity = () => useContext(RouteActivity);

export const RouteVisibility = createContext(true);
export function VisibleRouteResource({ children }: { children: ReactNode }) {
  return useContext(RouteVisibility) ? children : null;
}

const decoded = new WeakMap<object, Map<RouteKey | undefined, Record<string, unknown> & Carry>>();
function searchOf(search: Record<string, unknown>, route?: RouteKey) {
  let pages = decoded.get(search);
  if (!pages) decoded.set(search, (pages = new Map()));
  let page = pages.get(route);
  if (!page) {
    const read = routeAddress(route ?? "chat").read(
      route
        ? search
        : {
            target: search.target,
            work: search.work,
            thread: search.thread,
          },
    );
    page = {
      ...(route ? read.page : search),
      target: undefined,
      work: undefined,
      thread: undefined,
      ...read.carry,
    };
    pages.set(route, page);
  }
  return page;
}

export function useRouteSearchSlice<S>(select: (search: Record<string, unknown> & Carry) => S): S {
  const scope = useRouteActivity();
  const router = useRouter({ warn: false });
  const raw = !browserHasDocument() ? "" : browserAddress().search;
  const fallback = useMemo(() => Object.fromEntries(new URLSearchParams(raw)), [raw]);
  const selector = useRef(select);
  selector.current = select;
  const held = useRef<{ value: S } | undefined>(undefined);
  const subscribe = useCallback(
    (notify: () => void) => (router ? router.subscribe("onResolved", notify) : () => {}),
    [router],
  );
  const snapshot = useCallback(() => {
    const search =
      scope && !scope.current()
        ? scope.search
        : (router?.state.location.search ?? scope?.search ?? fallback);
    const value = selector.current(searchOf(search));
    if (held.current && deepEqual(held.current.value, value, { ignoreUndefined: false }))
      return held.current.value;
    held.current = { value };
    return value;
  }, [router, scope, fallback]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useRouteSearch<R extends RouteKey>(route: R): UrlPage<R> & Carry;
export function useRouteSearch(): Record<string, unknown> & Carry;
export function useRouteSearch(route?: RouteKey) {
  return useRouteSearchSlice((search) => (route ? searchOf(search, route) : search));
}
