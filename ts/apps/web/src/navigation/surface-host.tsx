import {
  browserAddress,
  openSeparateWindow,
  historyOf,
  navigateAddress,
  restoreTrayAddress,
  type AddressOptions,
  captureVisit,
  type Visit,
} from "#/route/address-transport";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import {
  appRouteMount,
  SURFACE_SHELLS,
  withoutWindowKeys,
  type AppSurface,
  type SurfaceShell,
} from "@pe/agent-contracts";
import { peClient } from "#/host/pe-client";
import { admittedDestination } from "./model";
import {
  nativeMessageSchema,
  postRendererMessage,
  type NativeWebView,
  type NativeMessageEvent,
} from "@pe/host-contracts/native-adapter";
import { useTitlebarArea } from "#/frame/measure";
type NativeWindow = Window & { chrome?: { webview?: NativeWebView } };

export interface SurfaceHost {
  surface: AppSurface;
  paneSession?: string;
  /** What this surface's shell may do; the bar and the router read it, never the surface name. */
  shell: SurfaceShell;
  /** Caption drawing alone is insufficient: the page must receive usable geometry. */
  overlay: boolean;
  titlebarArea: Pick<DOMRect, "x" | "y" | "width" | "height"> | null;
  native: boolean;
  pinned: boolean;
  setPinned(pinned: boolean): void;
  hidePanel(unpinnedOnly?: boolean): void;
  nativeHistory: { canGoBack: boolean; canGoForward: boolean } | null;
  navigateNativeHistory(direction: "back" | "forward"): boolean;
  openFullWindow(destination: string): boolean;
  navigationRefusal: string | null;
}

/** One destination policy for router changes, ordinary links and native document navigation. */
function surfaceDestination(
  surface: AppSurface,
  destination: string,
  origin: string,
): "local" | "window" | null {
  const admitted = admittedDestination(destination, origin);
  if (!admitted) return null;
  return appRouteMount(new URL(admitted, origin).pathname, surface) ? "local" : "window";
}

export function nativeNavigationHistory(message: unknown): SurfaceHost["nativeHistory"] {
  const parsed = nativeMessageSchema.safeParse(message);
  const value = parsed.success ? parsed.data : null;
  return value?.type === "navigation-history"
    ? { canGoBack: value.canGoBack, canGoForward: value.canGoForward }
    : null;
}

function navigateNativeHistory(direction: "back" | "forward"): boolean {
  const native = (window as NativeWindow).chrome?.webview;
  if (!native) return false;
  return postRendererMessage(native, { type: "navigate-history", direction });
}

/** Presentation state never changes the resource address handed to another surface. */
export function fullWindowDestination(destination: string, origin: string): string | null {
  const admitted = admittedDestination(destination, origin);
  if (!admitted) return null;
  const url = new URL(admitted, origin);
  url.search = withoutWindowKeys(url.searchParams).toString();
  return url.href;
}

export function openFullWindow(destination: string): boolean {
  const url = fullWindowDestination(destination, browserAddress().origin);
  if (!url) return false;
  const native = (window as NativeWindow).chrome?.webview;
  if (native) {
    return postRendererMessage(native, { type: "open-window", url });
  }
  const opened = openSeparateWindow(url);
  if (!opened) return false;
  opened.opener = null;
  return true;
}

const webHost: SurfaceHost = {
  surface: "web",
  shell: SURFACE_SHELLS.web,
  overlay: false,
  titlebarArea: null,
  native: false,
  pinned: false,
  setPinned,
  hidePanel,
  nativeHistory: null,
  navigateNativeHistory,
  openFullWindow,
  navigationRefusal: null,
};
const Context = createContext<SurfaceHost>(webHost);

function setPinned(pinned: boolean) {
  postRendererMessage((window as NativeWindow).chrome?.webview, { type: "panel-pin", pinned });
}
function hidePanel(unpinnedOnly = false) {
  postRendererMessage((window as NativeWindow).chrome?.webview, {
    type: "panel-hide",
    unpinnedOnly,
  });
}

export function SurfaceHostProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const shell = useRouterState({ select: (state) => state.location.search.shell });
  const navigationRequest = useRef<(destination: string, visit: Visit | "system") => void>(
    () => {},
  );
  const lastTrayLocation = useRef("/?shell=tray");
  const [navigationRefusal, setNavigationRefusal] = useState<string | null>(null);
  const [standalone, setStandalone] = useState(false);
  const browserArea = useTitlebarArea();
  const [pinned, syncPinned] = useState(false);
  const [native, setNative] = useState(false);
  const [paneSession, setPaneSession] = useState<string>();
  const [nativeHistory, setNativeHistory] = useState<SurfaceHost["nativeHistory"]>(null);
  useEffect(() => {
    const webview = (window as NativeWindow).chrome?.webview;
    setNative(!!webview);
    const syncNative = ({ data }: NativeMessageEvent) => {
      const parsed = nativeMessageSchema.safeParse(data);
      if (!parsed.success) return;
      if (parsed.data.type === "navigation-request") {
        navigationRequest.current(parsed.data.url, captureVisit(historyOf(router)));
        return;
      }
      const history = nativeNavigationHistory(data);
      if (history) {
        setNativeHistory(history);
        return;
      }
      if (parsed.data.type === "panel-state") syncPinned(parsed.data.pinned);
    };
    webview?.addEventListener("message", syncNative);
    postRendererMessage(webview, { type: "chrome-ready" });
    let active = true;
    if (webview)
      peClient.call("page.native-view.read", {}).then(
        ({ surface, session }) => {
          if (active && surface === "revit-pane") setPaneSession(session);
        },
        () => undefined,
      );
    const media = matchMedia("(display-mode: standalone)");
    const syncMode = () => setStandalone(media.matches);
    syncMode();
    media.addEventListener("change", syncMode);
    return () => {
      webview?.removeEventListener("message", syncNative);
      active = false;
      media.removeEventListener("change", syncMode);
    };
  }, []);
  const titlebarArea = native || shell === "tray" ? null : browserArea;
  const overlay = titlebarArea !== null;
  const open = useCallback(openFullWindow, []);
  const surface: AppSurface = paneSession
    ? "revit-pane"
    : shell === "tray"
      ? "tray"
      : standalone || overlay
        ? "pwa"
        : "web";
  const local = SURFACE_SHELLS[surface].routes !== "all";
  const localHref = useRouterState({ select: (state) => (local ? state.location.href : "") });
  useEffect(() => {
    document.documentElement.dataset.shell = surface;
  }, [surface]);
  const handoff = useCallback((destination: string) => {
    const opened = openFullWindow(destination);
    setNavigationRefusal(
      opened ? null : "The full window could not be opened. The tray stayed on its current route.",
    );
    return opened;
  }, []);
  navigationRequest.current = (destination, visit) => {
    const mode = surfaceDestination(surface, destination, browserAddress().origin);
    if (mode === "window") {
      if (visit === "system") handoff(destination);
      else visit(() => handoff(destination));
      return;
    }
    if (!mode) {
      setNavigationRefusal("This destination is not a registered app route.");
      return;
    }
    const url = new URL(destination, browserAddress().origin);
    const search = Object.fromEntries(url.searchParams);
    const options = {
      to: url.pathname as AddressOptions["to"],
      search: { ...search, shell: surface === "tray" ? "tray" : undefined },
      hash: url.hash.slice(1),
    };
    if (visit !== "system") void navigateAddress(visit, router, options);
  };
  useEffect(() => {
    if (!local) return;
    const decide = (destination: string) =>
      surfaceDestination(surface, destination, browserAddress().origin);
    const unblock = historyOf(router).block({
      enableBeforeUnload: false,
      blockerFn: ({ nextLocation }) => {
        const mode = decide(nextLocation.href);
        if (mode === "local") return false;
        if (mode === "window") handoff(nextLocation.href);
        else setNavigationRefusal("This destination is not a registered app route.");
        return true;
      },
    });
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.target instanceof Node === false)
        return;
      const anchor =
        event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!anchor || anchor.hasAttribute("download")) return;
      const mode = decide(anchor.href);
      if (!mode) return;
      event.preventDefault();
      navigationRequest.current(anchor.href, captureVisit(historyOf(router)));
    };
    document.addEventListener("click", click);
    return () => {
      unblock();
      document.removeEventListener("click", click);
    };
  }, [surface, local, router, handoff]);
  useEffect(() => {
    if (!local) return;
    if (surfaceDestination(surface, localHref, browserAddress().origin) === "local") {
      lastTrayLocation.current = localHref;
      return;
    }
    navigationRequest.current(localHref, "system");
    void restoreTrayAddress(router, lastTrayLocation.current);
  }, [surface, local, localHref, router]);
  const value = useMemo<SurfaceHost>(
    () => ({
      surface,
      paneSession,
      shell: SURFACE_SHELLS[surface],
      overlay,
      titlebarArea,
      native,
      pinned,
      setPinned,
      hidePanel,
      nativeHistory,
      navigateNativeHistory,
      openFullWindow: open,
      navigationRefusal,
    }),
    [
      surface,
      paneSession,
      overlay,
      titlebarArea,
      native,
      pinned,
      nativeHistory,
      open,
      navigationRefusal,
    ],
  );
  return <Context value={value}>{children}</Context>;
}

export const useSurfaceHost = () => use(Context);
