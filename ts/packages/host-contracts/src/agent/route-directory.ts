import { routeManifest, type AppTask, type RouteManifestEntry } from "./route-manifest.ts";
export { type AppTask } from "./route-manifest.ts";

type AppExposure = RouteManifestEntry["exposure"];
type RouteSurface = keyof RouteManifestEntry["surfaces"];
export type AppSurface = RouteSurface | "revit-strip" | "revit-pane";
type AppRouteMount = Exclude<RouteManifestEntry["surfaces"][RouteSurface], false>;
interface AppRoute {
  key: RouteManifestEntry["key"];
  surfaces: Readonly<Record<RouteSurface, AppRouteMount | false>>;
  path: string;
  title: string;
  label: string;
  description: string;
  iconKey: string;
  task: AppTask;
  exposure: AppExposure;
  aliases: string;
  runtimeNeed: string;
  satellites?: readonly { to: string; label: string }[];
  directory: boolean;
  resume?: "document";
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
