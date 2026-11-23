import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useRouterState } from "@tanstack/react-router";
import { routePath } from "./model";
import { useKernelFrame } from "#/shell/kernel-root";
import { attachLeaseChild, routeLeaseBound } from "#/shell/contributions";

export type RouteControlName = "controls" | "lamp" | "palette" | "inspector";
type Slot = {
  band: HTMLElement | null;
  setBand: (node: HTMLElement | null) => void;
  elements: Partial<Record<RouteControlName, HTMLElement | null>>;
  owners: Partial<Record<RouteControlName, symbol | null>>;
  claim: (slot: RouteControlName, owner: symbol) => void;
  release: (slot: RouteControlName, owner: symbol) => void;
  setElement: (slot: RouteControlName, element: HTMLElement | null) => void;
  /** The primary route's page palette (Ctrl+K): its open state and its own setter. */
  pagePalette: PagePalette | null;
  setPagePalette: (palette: PagePalette) => void;
  clearPagePalette: (owner: symbol) => void;
  /** The shell's global palette (Ctrl+Shift+K). */
  globalOpen: boolean;
  setGlobalOpen: (open: boolean) => boolean;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  dockHost: HTMLDivElement | null;
  setDockHost: (host: HTMLDivElement | null) => void;
  pinned: boolean;
  setPinned: (pinned: boolean | ((prior: boolean) => boolean)) => void;
};
type PagePalette = { owner: symbol; open: boolean; set: (open: boolean) => void };
const Context = createContext<Slot | null>(null);
export const BandDestination = createContext<{ node: HTMLElement | null } | null>(null);
/** The shell owns the band outlet. Routes cannot claim or replace the Situation slot. */
export function BandOutlet({ className }: { className?: string }) {
  return <div ref={useContext(Context)?.setBand} className={className} />;
}
export function useHasBand() {
  return useContext(Context)?.band != null;
}
export function RouteBand({ route, children }: { route: string; children: ReactNode }) {
  const shell = useContext(Context),
    dock = useContext(BandDestination);
  const primary = useIsPrimaryRoute(route);
  const target = dock ? dock.node : primary ? shell?.band : null;
  const [host] = useState(() =>
    typeof document === "undefined" ? null : document.createElement("div"),
  );
  useLayoutEffect(() => {
    if (!target || !host) return;
    // Lease gate FIRST: attach the band host as a child of the route's
    // contribution lease before publishing into the outlet. A bound route
    // whose lease is not active (retired) publishes nothing.
    const detach = attachLeaseChild(route, "band", () => host.remove());
    if (!detach && routeLeaseBound(route)) return;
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
  const shell = useKernelFrame();
  const frame = shell?.frame;
  const view = shell?.view;
  const chrome = shell?.snapshot.chrome;
  const [band, setBand] = useState<HTMLElement | null>(null);
  const [elements, setElements] = useState<Slot["elements"]>({});
  const [owners, setOwners] = useState<Slot["owners"]>({});
  const [localDrawer, setLocalDrawer] = useState(false);
  const setDrawerOpen = useCallback(
    (value: boolean) => {
      if (frame) frame.dispatch(frame.view(), { kind: "drawer", value });
      else setLocalDrawer(value);
    },
    [frame],
  );
  const [pagePalette, setPagePalette] = useState<PagePalette | null>(null);
  const clearPagePalette = useCallback(
    (owner: symbol) => setPagePalette((prior) => (prior?.owner === owner ? null : prior)),
    [],
  );
  const [localGlobal, setLocalGlobal] = useState(false);
  const setGlobalOpen = useCallback(
    (value: boolean) => {
      if (frame && view) return frame.dispatch(view, { kind: "palette", value }).kind === "applied";
      setLocalGlobal(value);
      return true;
    },
    [frame, view],
  );
  // One palette at a time: a page palette opening by its own key closes the global one.
  const pageOpen = pagePalette?.open ?? false;
  useEffect(() => {
    if (pageOpen && (chrome?.palette ?? localGlobal)) setGlobalOpen(false);
  }, [pageOpen, chrome?.palette, localGlobal, setGlobalOpen]);
  const [dockHost, setDockHost] = useState<HTMLDivElement | null>(null);
  const [localPinned, setLocalPinned] = useState(false);
  const setPinned: Slot["setPinned"] = useCallback(
    (next) => {
      if (!frame || !view) return setLocalPinned(next);
      frame.dispatch(view, {
        kind: "pinned",
        value: typeof next === "function" ? next(chrome?.pinned ?? false) : next,
      });
    },
    [frame, view, chrome?.pinned],
  );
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
        pagePalette,
        setPagePalette,
        clearPagePalette,
        globalOpen: chrome?.palette ?? localGlobal,
        setGlobalOpen,
        drawerOpen: chrome?.drawer ?? localDrawer,
        setDrawerOpen,
        dockHost,
        setDockHost,
        pinned: chrome?.pinned ?? localPinned,
        setPinned,
      }}
    >
      {children}
    </Context>
  );
}
export function SituationPinnedControl() {
  const context = useContext(Context);
  return <div ref={context?.setDockHost} className="pe-situation-dock" />;
}
export function useSituationDock() {
  const context = useContext(Context);
  if (!context) throw new Error("SituationDrawer requires RouteControlsProvider");
  return { dockHost: context.dockHost, pinned: context.pinned, setPinned: context.setPinned };
}
export function usePagePaletteOpen() {
  return useContext(Context)?.pagePalette?.open ?? false;
}
/**
 * Publish the real picker: its lifecycle and its setter, so the shell can open it from the bar
 * and close it when the global palette opens. Hidden Activities release the primary route claim.
 */
export function usePublishPagePalette(route: string, open: boolean, set: (open: boolean) => void) {
  const context = useContext(Context);
  const primary = useIsPrimaryRoute(route);
  const owner = useRef(Symbol(route)).current;
  const setter = useRef(set);
  setter.current = set;
  const publish = context?.setPagePalette;
  const clear = context?.clearPagePalette;
  useEffect(() => {
    if (!primary || !publish || !clear) return;
    // Lease gate FIRST: attach before publishing, so a retired route's
    // effect can never republish its palette into the shell.
    const detach = attachLeaseChild(route, "palette:page", () => clear(owner));
    if (!detach && routeLeaseBound(route)) return;
    publish({ owner, open, set: (next) => setter.current(next) });
    return () => {
      detach?.();
      clear(owner);
    };
  }, [primary, open, publish, clear, owner, route]);
}
/** The shell's one palette state: at most one of the page palette and the global palette is open. */
export function usePalette() {
  const context = useContext(Context);
  if (!context) throw new Error("usePalette requires RouteControlsProvider");
  const { pagePalette, globalOpen, setGlobalOpen } = context;
  const open: "page" | "global" | null = pagePalette?.open ? "page" : globalOpen ? "global" : null;
  return {
    open,
    /** The current route publishes a page palette the bar may open. */
    hasPage: pagePalette != null,
    show(kind: "page" | "global") {
      if (setGlobalOpen(kind === "global")) pagePalette?.set(kind === "page");
    },
    hide() {
      if (setGlobalOpen(false)) pagePalette?.set(false);
    },
  };
}
export function useSituationPresentation(route: string) {
  const slot = useContext(Context);
  const primary = useIsPrimaryRoute(route);
  return !primary || !slot?.band || slot.drawerOpen;
}
export function useDrawerPresentation(requested: boolean) {
  const slot = useContext(Context);
  const setOpen = slot?.setDrawerOpen;
  useEffect(() => {
    setOpen?.(requested);
  }, [requested, setOpen]);
  useEffect(() => {
    return () => setOpen?.(false);
  }, [setOpen]);
  return slot?.drawerOpen ?? requested;
}
export function useRouteControlPresence(slot: RouteControlName) {
  return Boolean(useContext(Context)?.owners[slot]);
}
export function useIsPrimaryRoute(route: string) {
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
/** A hidden Activity suspends this claim's effect; hosted routes keep their own local controls. */
export function PrimaryRouteControls({
  route,
  slot: name = "controls",
  children,
}: {
  route: string;
  slot?: RouteControlName;
  children: ReactNode;
}) {
  const slot = useContext(Context);
  const hosted = useContext(BandDestination);
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const token = useRef(Symbol(route)).current;
  const [portalHost] = useState(() => {
    if (typeof document === "undefined") return null;
    const element = document.createElement("div");
    element.className = "contents";
    return element;
  });
  const primary = hosted == null && pathname === routePath(route);
  const present = children != null && children !== false;
  const claim = slot?.claim;
  const release = slot?.release;
  const element = slot?.elements[name];
  const owns = slot?.owners[name] === token;
  useLayoutEffect(() => {
    if (!primary || !present || !claim || !release) return;
    // Lease gate FIRST: attach before claiming, so a bound route whose
    // lease has retired publishes no claim; while active, retire releases
    // the claim even if the Activity never unmounts cleanly.
    const detach = attachLeaseChild(route, `control:${name}`, () => release(name, token));
    if (!detach && routeLeaseBound(route)) return;
    claim(name, token);
    return () => {
      detach?.();
      release(name, token);
    };
  }, [primary, present, claim, release, token, name, route]);
  useLayoutEffect(() => {
    if (!primary || !owns || !element || !portalHost) return;
    // Hidden Activities defer renders, including removal of their old portal children. Detach
    // this owner's host at the layout boundary so two bands can never share the shell's space.
    element.replaceChildren(portalHost);
    return () => portalHost.remove();
  }, [primary, owns, element, portalHost]);
  if (!slot || !primary) return <>{children}</>;
  return portalHost ? createPortal(children, portalHost) : null;
}
