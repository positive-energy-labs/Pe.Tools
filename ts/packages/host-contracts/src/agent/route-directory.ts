import { routeManifest, type RouteManifestEntry } from "./route-manifest.ts";
export { type AppTask } from "./route-manifest.ts";

/** The surfaces a route declares its own mount for. */
type RouteSurface = keyof RouteManifestEntry["surfaces"];
/** Revit's ribbon strip and dockable pane host the same app without a per-route column of their own. */
export type AppSurface = RouteSurface | "revit-strip" | "revit-pane";
type AppRouteMount = Exclude<RouteManifestEntry["surfaces"][RouteSurface], false>;
export function appRouteByPath(path: string): RouteManifestEntry | undefined {
  return routeManifest.find(
    (route) => route.path === path || route.satellites.some((satellite) => satellite.to === path),
  );
}
export function appRouteByKey(key: string): RouteManifestEntry | undefined {
  return routeManifest.find((route) => route.key === key);
}
export function routePath(key: string): string {
  const route = appRouteByKey(key);
  if (!route) throw Error(`Unknown web route: ${key}`);
  return route.path;
}

/**
 * What one surface's shell may do. The app bar and the router read this record and never branch
 * on the surface name: a surface ruling is a change to this data, not a new `if`.
 */
export interface SurfaceShell {
  /** How a route mounts here. */
  mount: AppRouteMount;
  /** Whose per-route declaration mounts a route here; null mounts none, so every route opens a window. */
  declared: RouteSurface | null;
  /** Route keys mounted locally; every other registered route opens a full window. */
  routes: "all" | readonly string[];
  home: { path: string; label: string };
  /** Route icons after Home. Without a picker, the pressed icon is the location. */
  icons: readonly {
    route: string;
    label: string;
    iconKey: "Inbox" | "MessageSquare" | "Settings2";
  }[];
  /**
   * The bar's field: `global` is the route field that opens the Ctrl+Shift+K open-work ledger;
   * `page` shows the route's name and opens its own Ctrl+K page palette, with no global search.
   */
  field: "global" | "page";
  /** Settings door: the quick popover, or the Settings route. Either way Settings must be in `routes`. */
  settings: "quick" | "route";
}

const fullShell = {
  mount: "full",
  routes: "all",
  home: { path: "/", label: "Home / tool directory" },
  icons: [{ route: "chat", label: "Open Pea", iconKey: "MessageSquare" }],
  field: "global",
  settings: "quick",
} as const;

export const SURFACE_SHELLS: Readonly<Record<AppSurface, SurfaceShell>> = {
  web: { ...fullShell, declared: "web" },
  pwa: { ...fullShell, declared: "pwa" },
  "revit-pane": { ...fullShell, declared: "web" },
  // The strip draws one Page per tier panel and no app bar; every route opens outside it.
  "revit-strip": {
    mount: "compact",
    declared: null,
    routes: [],
    home: { path: "/", label: "Home / tool directory" },
    icons: [],
    field: "page",
    settings: "route",
  },
  tray: {
    mount: "compact",
    declared: "tray",
    routes: ["home", "chat", "settings"],
    home: { path: "/", label: "Register desk" },
    icons: [
      { route: "chat", label: "Pea Inbox", iconKey: "Inbox" },
      { route: "settings", label: "Settings", iconKey: "Settings2" },
    ],
    field: "page",
    settings: "route",
  },
};

export function appRouteMount(path: string, surface: AppSurface): AppRouteMount | undefined {
  const declared = SURFACE_SHELLS[surface].declared;
  return (declared && appRouteByPath(path)?.surfaces[declared]) || undefined;
}
