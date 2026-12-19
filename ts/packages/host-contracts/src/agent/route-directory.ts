import { routeManifest, type AppTask, type RouteManifestEntry } from "./route-manifest.ts";
export { type AppTask } from "./route-manifest.ts";

type AppExposure = RouteManifestEntry["exposure"];
/** The surfaces a route declares its own mount for. */
type RouteSurface = keyof RouteManifestEntry["surfaces"];
/** Revit's ribbon strip and dockable pane host the same app without a per-route column of their own. */
export type AppSurface = RouteSurface | "revit-strip" | "revit-pane";
type AppRouteMount = Exclude<RouteManifestEntry["surfaces"][RouteSurface], false>;
interface AppRoute {
  key: RouteManifestEntry["key"];
  surfaces: Readonly<Record<RouteSurface, AppRouteMount | false>>;
  path: string;
  title: string;
  label: string;
  description: string;
  /** Any Lucide icon name; codegen:routes refuses one `lucide-react` does not export. */
  iconKey: string;
  task: AppTask;
  exposure: AppExposure;
  aliases: string;
  runtimeNeed: string;
  satellites?: readonly { to: string; label: string }[];
  directory: boolean;
  resume?: "document";
  referrerPolicy?: RouteManifestEntry["referrerPolicy"];
}

export const ROUTE_DIRECTORY: readonly AppRoute[] = routeManifest.map(
  ({
    key,
    path,
    title,
    label,
    surfaces,
    icon,
    category,
    blurb,
    exposure,
    aliases,
    runtimeNeed,
    satellites,
    listed,
    ...entry
  }) => ({
    key,
    path,
    title,
    label,
    surfaces,
    exposure,
    runtimeNeed,
    satellites,
    iconKey: icon,
    task: category,
    description: blurb,
    aliases: aliases.join(" "),
    directory: listed,
    ...("resume" in entry ? { resume: entry.resume } : {}),
    ...("referrerPolicy" in entry ? { referrerPolicy: entry.referrerPolicy } : {}),
  }),
);

export function appRouteByPath(path: string): AppRoute | undefined {
  return ROUTE_DIRECTORY.find(
    (route) => route.path === path || route.satellites?.some((satellite) => satellite.to === path),
  );
}
export function appRouteByKey(key: string): AppRoute | undefined {
  return ROUTE_DIRECTORY.find((route) => route.key === key);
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
