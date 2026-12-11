import { useMemo } from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import {
  routeAddress,
  type ExecutionTarget,
  type RouteKey,
  type RoutePage,
} from "@pe/host-contracts/agent";
import { captureVisit, commitAddress, historyOf, rawQuery } from "./url";
import { parseTarget } from "./target-codec";

/**
 * A plain file route's fields: the typed page its URL names, the document it is on, and the one
 * way to change a field (updating URL search params directly via TanStack Router).
 */
export function useRouteFields<R extends RouteKey>(route: R) {
  const router = useRouter();
  const search = useRouterState({
    select: (state) => {
      const text = state.location.searchStr;
      return text.startsWith("?") ? text.slice(1) : text;
    },
  });
  return useMemo(() => {
    const address = routeAddress(route);
    const params = new URLSearchParams(search);
    const document = parseTarget(params.get("target"));
    const target: ExecutionTarget = document
      ? { kind: "document", key: document }
      : { kind: "host" };
    return {
      page: address.read(Object.fromEntries(params)).page,
      target,
      /** The address as text: the scope a subject is stated under (`useRouteSubject`). */
      search,
      /** Move the named fields; a field set to its default leaves the address. */
      set: (patch: Partial<RoutePage<R>>) => {
        const next = rawQuery(router);
        for (const [name, text] of Object.entries(address.write(patch))) {
          if (text === undefined || text === null) next.delete(name);
          else next.set(name, text);
        }
        void commitAddress(
          captureVisit(historyOf(router)),
          router,
          historyOf(router).location.pathname,
          next,
          { replace: true },
        );
      },
    };
  }, [route, search, router]);
}
