import { field, text, type RouteDeclaration } from "./route-field.ts";
import { spaceAddress } from "./routes/space.ts";
import {
  chatAddress,
  designSystemAddress,
  ductLossAddress,
  ductSystemsAddress,
  familiesAddress,
  fansAddress,
  homeAddress,
  machineControlsAddress,
  opsAddress,
  pageAddress,
  podsAddress,
  roomsAddress,
  settingsAddress,
  takeoffsAddress,
  versionsAddress,
} from "./routes/table.generated.ts";

export const APP_TASKS = [
  "Start / open work",
  "Build / audit families",
  "Calculate loads & airflow",
  "Coordinate model data",
  "Ask / automate",
  "Explore / maintain",
] as const;
export type AppTask = (typeof APP_TASKS)[number] | "Inspect changes";

/** static: draws without the host. read: draws host readings (`useReading`). work: edits a Work (`useWork`). */
export type RouteKind = "static" | "read" | "work";
/** How a route mounts on one surface; false mounts none, so the route opens a full window. */
export type RouteMount = "full" | "compact" | false;

export interface RouteManifestEntry {
  readonly key: ManifestRouteKey;
  /** The product package that owns the route; absent for the app's own routes. */
  readonly product?: string;
  readonly kind: RouteKind;
  /** The Revit document the route needs open before it draws. */
  readonly needs: "nothing" | "project";
  readonly path: string;
  readonly title: string;
  /** The route's name in navigation. */
  readonly label: string;
  /** A Lucide icon name. */
  readonly icon: string;
  readonly category: AppTask;
  readonly blurb: string;
  /** Other words One Find matches. */
  readonly aliases: readonly string[];
  readonly exposure: "Main" | "Preview" | "Archive";
  /** Whether the tool directory lists the route. */
  readonly listed: boolean;
  readonly runtimeNeed: string;
  /** Reopening the route returns to the document it last held. */
  readonly resume?: "document";
  /** Addresses under the route that are not routes of their own. */
  readonly satellites: readonly { readonly to: string; readonly label: string }[];
  readonly surfaces: Readonly<Record<"web" | "pwa" | "tray", RouteMount>>;
  /** Each pane's title and one-line purpose, by pane id: what Tutorial (Alt+/) teaches. */
  readonly panes: Readonly<Record<string, { readonly title: string; readonly purpose: string }>>;
}

type ManifestMetadata = Omit<RouteManifestEntry, "key" | "path" | "title" | "satellites"> &
  Partial<Pick<RouteManifestEntry, "satellites">>;

type BuiltinRoute = RouteDeclaration & {
  manifest?: ManifestMetadata;
  placePolicy?: "none" | "singleton" | { subject: string };
  /** C# member name when it differs from the route key. */
  launchName?: string;
};

const fullWindow = { web: "full", pwa: "full", tray: false } as const;
const compactTray = { ...fullWindow, tray: "compact" } as const;
const noMount = { web: false, pwa: false, tray: false } as const;

/** A route owns its URL, state, and optional web manifest here. */
export const routeDeclarations = {
  chat: {
    ...chatAddress,
    path: "/pea",
    title: "Pea",
    placePolicy: "none",
    launchName: "Pea",
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Workbench",
      icon: "MessageSquare",
      category: "Ask / automate",
      blurb: "The Pea agent workbench.",
      aliases: ["chat", "agent", "assistant", "threads"],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Chat requires Tools. Some tasks also require Revit.",
      surfaces: compactTray,
      panes: {
        chat: {
          title: "Chat",
          purpose: "Read and compose",
        },
        threads: {
          title: "Threads",
          purpose: "Choose a conversation",
        },
      },
    },
  },
  "design-system": {
    ...designSystemAddress,
    path: "/design-system",
    title: "Design System",
    manifest: {
      kind: "static",
      needs: "nothing",
      label: "Design language",
      icon: "Palette",
      category: "Explore / maintain",
      blurb: "Live tokens, kit primitives, the editor and the Revit facsimile",
      aliases: ["Design", "language"],
      exposure: "Preview",
      listed: true,
      runtimeNeed: "Browser swatch",
      satellites: [
        {
          to: "/design-system/revit",
          label: "revit",
        },
      ],
      surfaces: fullWindow,
      panes: {
        main: {
          title: "Design System",
          purpose: "Browse live tokens and kit primitives",
        },
      },
    },
  },
  "duct-loss": {
    ...ductLossAddress,
    path: "/duct-loss",
    title: "Duct Loss",
    manifest: {
      product: "ducts",
      kind: "read",
      needs: "nothing",
      label: "Duct friction",
      icon: "Wind",
      category: "Calculate loads & airflow",
      blurb: "Calculate duct friction with intermediate terms beside the equation",
      aliases: ["friction", "airflow", "pressure", "calculator"],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Host calculation",
      surfaces: fullWindow,
      panes: {
        charts: {
          title: "Charts",
          purpose: "Inspect the friction law",
        },
        inputs: {
          title: "Inputs",
          purpose: "Type a duct and read its loss",
        },
        wheel: {
          title: "Wheel",
          purpose: "Drag diameter or airflow",
        },
      },
    },
  },
  "duct-systems": {
    ...ductSystemsAddress,
    path: "/duct-systems",
    title: "Ducts",
    manifest: {
      product: "duct-systems",
      kind: "work",
      needs: "project",
      label: "Pressure drop",
      icon: "Wind",
      category: "Calculate loads & airflow",
      blurb: "Review duct systems, stage inputs and rulings, and plan writes to Revit",
      aliases: ["duct", "pressure", "airflow", "systems"],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Revit for model reads and writes",
      resume: "document",
      surfaces: fullWindow,
      panes: {
        design: {
          title: "Design",
          purpose: "Stage the design criteria and friction rate over the firm file",
        },
        "e-inbox": {
          title: "Rulings",
          purpose: "Review assumptions and planned writes",
        },
        "e-picture": {
          title: "Picture",
          purpose: "Inspect the model or schematic",
        },
        "e-rules": {
          title: "This system’s rules",
          purpose: "Review fitting rules for the opened systems",
        },
        "e-rules-all": {
          title: "All-systems rules",
          purpose: "Price every read fitting type",
        },
        "e-sidebar": {
          title: "System tree",
          purpose: "Inspect the opened systems and their runs",
        },
        "e-systems": {
          title: "Systems",
          purpose: "Choose a system to inspect",
        },
      },
    },
  },
  families: {
    ...familiesAddress,
    path: "/families",
    title: "Families",
    manifest: {
      kind: "work",
      needs: "project",
      label: "Family Foundry",
      icon: "Table2",
      category: "Build / audit families",
      blurb: "Audit and reconcile loaded family parameters",
      aliases: ["audit", "parameters"],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Revit for model actions",
      resume: "document",
      surfaces: fullWindow,
      panes: {
        main: {
          title: "Families",
          purpose: "Audit family values",
        },
      },
    },
  },
  fans: {
    ...fansAddress,
    path: "/fans",
    title: "Fans",
    manifest: {
      product: "fans",
      kind: "work",
      needs: "project",
      label: "Fan ESP",
      icon: "Wind",
      category: "Calculate loads & airflow",
      blurb: "Inspect fan paths, inputs and pressure requirements",
      aliases: ["fan", "ESP", "pressure"],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Revit for model reads and writes",
      resume: "document",
      surfaces: fullWindow,
      panes: {
        "calc-inputs": {
          title: "Inputs",
          purpose: "Edit fan inputs",
        },
        "calc-ledger": {
          title: "Ledger",
          purpose: "Inspect ESP and provenance",
        },
        "calc-picture": {
          title: "Picture",
          purpose: "Inspect fan paths",
        },
        "calc-roster": {
          title: "Fans",
          purpose: "Open fan ports",
        },
      },
    },
  },
  home: {
    ...homeAddress,
    path: "/",
    title: "Home",
    placePolicy: "none",
    manifest: {
      kind: "static",
      needs: "nothing",
      label: "Home",
      icon: "House",
      category: "Start / open work",
      blurb: "Find tools and resume open work",
      aliases: [],
      exposure: "Main",
      listed: false,
      runtimeNeed: "Host activity and tool directory",
      surfaces: compactTray,
      panes: {
        main: {
          title: "Home",
          purpose: "Find tools and inspect activity",
        },
      },
    },
  },
  "machine-controls": {
    ...machineControlsAddress,
    path: "/machine-controls",
    title: "Machine",
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Machine",
      icon: "Server",
      category: "Start / open work",
      blurb: "Revit lifecycle and document commands for the Register desk",
      aliases: [],
      exposure: "Main",
      listed: false,
      runtimeNeed: "Host document discovery and Revit lifecycle",
      surfaces: noMount,
      panes: {
        controls: {
          title: "Machine",
          purpose: "Hold the desk’s Revit controls",
        },
      },
    },
  },
  ops: {
    ...opsAddress,
    path: "/ops",
    title: "Ops",
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Host API",
      icon: "Terminal",
      category: "Explore / maintain",
      blurb: "Inspect catalog operations and original action receipts",
      aliases: ["host", "api", "operations", "playground"],
      exposure: "Preview",
      listed: true,
      runtimeNeed: "Host; Revit depends on the operation",
      surfaces: fullWindow,
      panes: {
        main: {
          title: "Ops",
          purpose: "Inspect requests, read results and control original receipts",
        },
      },
    },
  },
  page: {
    ...pageAddress,
    path: "/page",
    title: "Page",
    placePolicy: { subject: "page" },
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Page",
      icon: "PanelsTopLeft",
      category: "Start / open work",
      blurb: "Open a Page on a document",
      aliases: ["pages", "page"],
      exposure: "Main",
      listed: false,
      runtimeNeed: "Host; a document when the Page declares one",
      surfaces: fullWindow,
      panes: {
        main: {
          title: "Page",
          purpose: "Show a Page on its document",
        },
      },
    },
  },
  pods: {
    ...podsAddress,
    path: "/pods",
    title: "Pods",
    placePolicy: { subject: "member" },
    manifest: {
      kind: "work",
      needs: "nothing",
      label: "Pods",
      icon: "Settings2",
      category: "Ask / automate",
      blurb: "Author a Pod member and inspect its runs.",
      aliases: ["Pods"],
      exposure: "Preview",
      listed: true,
      runtimeNeed: "Host catalogue; Revit depends on the pod",
      surfaces: fullWindow,
      panes: {
        goal: {
          title: "Goal",
          purpose: "See what remains before a run",
        },
        members: {
          title: "Members",
          purpose: "Browse installed Pod members",
        },
        runs: {
          title: "Runs",
          purpose: "Inspect member or Pod runs",
        },
        sheet: {
          title: "Member fields",
          purpose: "Edit the member’s arbitrary JSON over its saved bytes",
        },
      },
    },
  },
  rooms: {
    ...roomsAddress,
    path: "/rooms",
    title: "Rooms",
    manifest: {
      product: "rooms",
      kind: "work",
      needs: "project",
      label: "Rooms",
      icon: "LayoutGrid",
      category: "Calculate loads & airflow",
      blurb: "Partition a plan into rooms and state each room's fields",
      aliases: ["room", "zone", "space", "partition"],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Revit for model reads and writes",
      resume: "document",
      surfaces: fullWindow,
      panes: {
        fields: {
          title: "Fields",
          purpose: "State each room's fields",
        },
        plan: {
          title: "Plan",
          purpose: "See the plan with its zones and rooms",
        },
        roster: {
          title: "Rooms",
          purpose: "Choose a plan and its rooms",
        },
      },
    },
  },
  // Address retained for saved state and links; this has no standalone web route.
  "session-admin": {
    path: "/session-admin",
    title: "Sessions",
    fields: { session: field(text(), {}) },
  },
  settings: {
    ...settingsAddress,
    path: "/settings",
    title: "Settings",
    placePolicy: "singleton",
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Settings",
      icon: "Settings2",
      category: "Explore / maintain",
      blurb: "This machine and every route's user settings",
      aliases: [
        "machine",
        "Revit",
        "update",
        "share",
        "providers",
        "approvals",
        "host",
        "theme",
        "preferences",
      ],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Host machine configuration",
      surfaces: compactTray,
      panes: {
        settings: {
          title: "This machine",
          purpose: "Revit, updates, sharing, providers and appearance on this machine",
        },
        sheet: {
          title: "Settings",
          purpose: "Read and change settings at their saved home",
        },
      },
    },
  },
  // Space picture addresses still open from owning surfaces.
  space: {
    ...spaceAddress,
    path: "/space",
    title: "Space",
  },
  takeoffs: {
    ...takeoffsAddress,
    path: "/takeoffs",
    title: "View adoption",
    manifest: {
      product: "rooms",
      kind: "work",
      needs: "project",
      label: "Manual J",
      icon: "Map",
      category: "Calculate loads & airflow",
      blurb: "Adopt zoning regions from chosen views.",
      aliases: ["manual", "j", "loads", "rhvac", "zones"],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Revit for model actions; browsing saved data is separate",
      resume: "document",
      surfaces: fullWindow,
      panes: {
        adoption: {
          title: "View adoption",
          purpose: "Choose plans and stage designer region names and system tags",
        },
      },
    },
  },
  versions: {
    ...versionsAddress,
    path: "/versions",
    title: "Versions",
    manifest: {
      kind: "static",
      needs: "nothing",
      label: "Versions",
      icon: "GitBranch",
      category: "Inspect changes",
      blurb: "Compare changes on a siding with the main model.",
      aliases: ["sidings", "compare"],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Browser",
      surfaces: fullWindow,
      panes: {
        versions: {
          title: "Versions",
          purpose: "See how model versions and sidings fit together",
        },
      },
    },
  },
} as const satisfies Readonly<Record<string, BuiltinRoute>>;

type Routes = typeof routeDeclarations;
export type RouteKey = keyof Routes;
type ManifestRouteKey = {
  [K in RouteKey]: Routes[K] extends { manifest: object } ? K : never;
}[RouteKey];
type ManifestEntry = {
  [K in ManifestRouteKey]: Routes[K]["manifest"] &
    Pick<Routes[K], "path" | "title"> & { key: K; satellites: RouteManifestEntry["satellites"] };
}[ManifestRouteKey];

/** Navigation, Tutorial, and launch links use routes with a web manifest. */
export const routeManifest = Object.entries(routeDeclarations).flatMap(([key, route]) =>
  "manifest" in route
    ? [{ satellites: [], ...route.manifest, key, path: route.path, title: route.title }]
    : [],
) as readonly ManifestEntry[];
