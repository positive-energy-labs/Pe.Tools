import { useContext, useMemo, useSyncExternalStore } from "react";
import { useRouter } from "@tanstack/react-router";
import {
  routeAddress,
  type ExecutionTarget,
  type RouteKey,
  type RoutePage,
} from "@pe/agent-contracts";
import { AdmissionScope } from "#/shell/admission-port";
import { useShellNavigation } from "#/shell/places-navigation";
import { admittedRouterAddress } from "#/shell/typed-address";
import { historyOf } from "./address-transport";
import { parseTarget } from "./target-codec";

/**
 * A plain file route's fields: the typed page its address names, the document it is on, and the one
 * way to change a field.
 *
 * Interim seam (Wave 2, ADR 0067 Contract 3): the frame still opens a Place for a tool route and
 * moves the address's fields onto the Place's host row, so inside a Place the fields are read from
 * and written to that row. Outside one they are the router's own search. When the frame stops
 * opening Places, the Place branch goes and this is the router's search alone.
 */
export function useRouteFields<R extends RouteKey>(route: R) {
  const router = useRouter();
  const places = useShellNavigation()?.address;
  const place = useContext(AdmissionScope)?.place() ?? null;
  const port = useMemo(
    () => (places && place ? places(place) : admittedRouterAddress(historyOf(router))),
    [places, place, router],
  );
  const search = useSyncExternalStore(port.subscribe, () => port.read().toString());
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
      set: (patch: Partial<RoutePage<R>>) =>
        port.patch(
          Object.fromEntries(
            Object.entries(address.write(patch)).map(([name, text]) => [name, text ?? null]),
          ),
        ),
    };
  }, [route, search, port]);
}
