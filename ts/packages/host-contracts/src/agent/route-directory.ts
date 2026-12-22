import { routeManifest, type RouteManifestEntry } from "./route-manifest.ts";

type RouteSurface = keyof RouteManifestEntry["surfaces"];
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

export interface SurfaceShell {
  mount: AppRouteMount;
  declared: RouteSurface | null;
  routes: "all" | readonly string[];
  home: { path: string; label: string };
  icons: readonly {
    route: string;
    label: string;
    iconKey: "Inbox" | "MessageSquare" | "Settings2";
  }[];
  field: "global" | "page";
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
