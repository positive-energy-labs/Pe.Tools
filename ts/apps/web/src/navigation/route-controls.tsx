import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useRouterState } from "@tanstack/react-router";
import { routePath } from "./model";
import { attachLeaseChild } from "#/shell/contributions";

export type RouteControlName = "controls" | "lamp" | "inspector";
type Slot = {
  band: HTMLElement | null;
  setBand: (node: HTMLElement | null) => void;
  elements: Partial<Record<RouteControlName, HTMLElement | null>>;
  owners: Partial<Record<RouteControlName, symbol | null>>;
  claim: (slot: RouteControlName, owner: symbol) => void;
  release: (slot: RouteControlName, owner: symbol) => void;
  setElement: (slot: RouteControlName, element: HTMLElement | null) => void;
};
const Context = createContext<Slot | null>(null);
export const BandDestination = createContext<{ node: HTMLElement | null } | null>(null);
export function RouteBand({ route, children }: { route: string; children: ReactNode }) {
  const shell = useContext(Context),
    dock = useContext(BandDestination);
  const primary = useIsPrimaryRoute(route);
  const target = dock ? dock.node : primary ? shell?.band : null;
  const [host] = useState(() => (!browserHasDocument() ? null : document.createElement("div")));
  useLayoutEffect(() => {
    if (!target || !host) return;
    // Lease gate FIRST: attach the band host as a child of the route's
    // contribution lease before publishing into the outlet. A bound route
    // whose lease is not active (retired) publishes nothing.
    const detach = attachLeaseChild(route, "band", () => host.remove());
    if (detach === null) return;
    host.className = "contents";
    target.replaceChildren(host);
    return () => {
      detach?.();
      host.remove();
    };
  }, [target, host, route]);
  return target && host ? createPortal(children, host) : null;
}
export function RouteControlsProvider({ children }: { children: ReactNode }) {
  const [band, setBand] = useState<HTMLElement | null>(null);
  const [elements, setElements] = useState<Slot["elements"]>({});
  const [owners, setOwners] = useState<Slot["owners"]>({});
  const setElement = useCallback(
    (slot: RouteControlName, element: HTMLElement | null) =>
      setElements((prior) => (prior[slot] === element ? prior : { ...prior, [slot]: element })),
    [],
  );
  const claim = useCallback(
    (slot: RouteControlName, owner: symbol) =>
      setOwners((prior) => (prior[slot] === owner ? prior : { ...prior, [slot]: owner })),
    [],
  );
  const release = useCallback(
    (slot: RouteControlName, token: symbol) =>
      setOwners((prior) => (prior[slot] === token ? { ...prior, [slot]: null } : prior)),
    [],
  );
  return (
    <Context
      value={{
        band,
        setBand,
        elements,
        setElement,
        owners,
        claim,
        release,
      }}
    >
      {children}
    </Context>
  );
}
export function useSituationPresentation(route: string) {
  const slot = useContext(Context);
  const primary = useIsPrimaryRoute(route);
  return !primary || !slot?.band;
}
export function useRouteControlPresence(slot: RouteControlName) {
  return Boolean(useContext(Context)?.owners[slot]);
}
function useIsPrimaryRoute(route: string) {
  const slot = useContext(Context);
  const hosted = useContext(BandDestination);
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return slot != null && hosted == null && pathname === routePath(route);
}
export function RouteControlsOutlet({
  slot: name = "controls",
  as = "span",
  className = "pe-appbar-controls",
}: {
  slot?: RouteControlName;
  as?: "span" | "div";
  className?: string;
}) {
  const slot = useContext(Context);
  const setElement = slot?.setElement;
  const ref = useCallback(
    (element: HTMLElement | null) => setElement?.(name, element),
    [setElement, name],
  );
  return as === "div" ? (
    <div ref={ref} className={className} />
  ) : (
    <span ref={ref} className={className} />
  );
}
