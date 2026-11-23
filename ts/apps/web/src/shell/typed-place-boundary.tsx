import { useContext, useRef, useState, useEffect, type ReactNode } from "react";
import { RouteVisibility, useRouteActivity } from "@pe/web-kernel/route/activity";
import { createAdmittedPlace, type AdmittedPlace } from "./typed-place";
import type { AdmittedAddressPort } from "./typed-address";
import { routerEntryToken, type EntryHistory } from "./router-entry-history";
import { AdmissionScope } from "./admission-port";
import { createShellKernel } from "./kernel";

/** The router's existing history is the only URL owner; writes also notify Back/Forward listeners. */
export function admittedRouterAddress(history: EntryHistory): AdmittedAddressPort {
  return {
    read: () => new URLSearchParams(history.location.search),
    entry: () => routerEntryToken(history.location.state).id,
    historyEntry: () => {
      const state = history.location.state;
      const entry = routerEntryToken(state);
      return {
        token: entry.id,
        position: state.__TSR_index,
        checkpoint: entry.admission,
        picker: "__peDocumentPick" in state && state.__peDocumentPick === true,
      };
    },
    checkpoint: (entry) => history.recordAdmission?.(entry),
    write(search, mode, picker) {
      const query = search.toString();
      // Carry the entry's state: a dropped route-tab tag left the tab without custody until re-render.
      history[mode](
        `${history.location.pathname}${query ? `?${query}` : ""}${history.location.hash}`,
        { ...history.location.state, __peDocumentPick: picker === true },
      );
    },
    subscribe: (listener) =>
      history.subscribe(({ action }) => listener(/^(BACK|FORWARD|GO)$/.test(action.type))),
  };
}

export function PlaceBoundary<State extends { dispose(): void }>({
  identity,
  path,
  route,
  address,
  children,
}: {
  identity: object;
  path: string;
  route?: string;
  address: AdmittedAddressPort;
  children: (place: AdmittedPlace<State>) => ReactNode;
}) {
  const scope = useRouteActivity();
  const wired = useContext(AdmissionScope);
  const [standalone] = useState(() =>
    wired || !address.entry
      ? null
      : createShellKernel({
          savePlaces: async () => ({ kind: "refused", reason: "closed" }),
        }),
  );
  const [lease] = useState(() =>
    standalone?.root.attach(
      route ?? path,
      { entry: () => address.entry?.() ?? "", current: () => true },
      () => path,
    ),
  );
  const admission = wired ?? lease;
  useEffect(() => {
    if (!standalone) return;
    const reach = () => standalone.root.reach(address.entry?.() ?? "");
    reach();
    return address.subscribe(reach);
  }, [standalone, address]);
  const visible = useContext(RouteVisibility);
  const held = useRef<AdmittedPlace<State> | null>(null);
  const lifetime = useRef({ identity, address, scope });
  const [ready, setReady] = useState<AdmittedPlace<State> | null>(null);
  useEffect(() => {
    let place = held.current;
    if (
      place &&
      (lifetime.current.identity !== identity ||
        lifetime.current.scope !== scope ||
        lifetime.current.address !== address)
    ) {
      if (lifetime.current.scope) lifetime.current.scope.retire(place);
      else place.dispose();
      place = null;
      held.current = null;
    }
    if (!place) {
      lifetime.current = { identity, address, scope };
      const captured = scope
        ? new URLSearchParams(
            Object.entries(scope.search).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : address.read();
      place = createAdmittedPlace<State>({
        admission: admission ?? undefined,
        scope: scope ?? {
          pathname: path,
          search: Object.fromEntries(captured),
          current: () => true,
          retain() {},
          retire() {},
        },
        address,
        search: captured,
        visible,
      });
      held.current = place;
    }
    place.setVisible(visible);
    setReady(place);
    return () => {
      place.setVisible(false);
      if (!scope) {
        place.dispose();
        held.current = null;
      }
    };
  }, [identity, address, scope, visible, path, admission]);
  return ready && lifetime.current.identity === identity && lifetime.current.address === address
    ? children(ready)
    : null;
}
