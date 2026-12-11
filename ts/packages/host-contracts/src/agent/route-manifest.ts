/**
 * The Route Manifest (ADR 0067, Contract 3): every route the app serves, as plain authored data.
 * Navigation, One Find, Tutorial, the host registry and Pea's directory read a route's address,
 * words and panes from here; nothing here draws, reads the host or imports a route's code.
 */

/** static: draws without the host. read: draws host readings (`useReading`). work: edits a Work (`useWork`). */
export type RouteKind = "static" | "read" | "work";
/** How a route mounts on one surface; false mounts none, so the route opens a full window. */
export type RouteMount = "full" | "compact" | false;

export interface RouteManifestEntry {
  readonly key: string;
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
  readonly category: string;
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

export const routeManifest = [
  {
    key: "chat",
    kind: "read",
    needs: "nothing",
    path: "/pea",
    title: "Pea",
    label: "Workbench",
    icon: "MessageSquare",
    category: "Ask / automate",
    blurb: "The Pea agent workbench.",
    aliases: ["chat", "agent", "assistant", "threads"],
    exposure: "Main",
    listed: true,
    runtimeNeed: "Chat requires Tools. Some tasks also require Revit.",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: "compact",
    },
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
  {
    key: "design-system",
    kind: "static",
    needs: "nothing",
    path: "/design-system",
    title: "Design System",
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
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
    panes: {
      main: {
        title: "Design System",
        purpose: "Browse live tokens and kit primitives",
      },
    },
  },
  {
    key: "duct-loss",
    product: "ducts",
    kind: "read",
    needs: "nothing",
    path: "/duct-loss",
    title: "Duct Loss",
    label: "Duct friction",
    icon: "Wind",
    category: "Calculate loads & airflow",
    blurb: "Calculate duct friction with intermediate terms beside the equation",
    aliases: ["friction", "airflow", "pressure", "calculator"],
    exposure: "Main",
    listed: true,
    runtimeNeed: "Host calculation",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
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
  {
    key: "duct-systems",
    product: "duct-systems",
    kind: "work",
    needs: "project",
    path: "/duct-systems",
    title: "Ducts",
    label: "Pressure drop",
    icon: "Wind",
    category: "Calculate loads & airflow",
    blurb: "Review duct systems, stage inputs and rulings, and plan writes to Revit",
    aliases: ["duct", "pressure", "airflow", "systems"],
    exposure: "Main",
    listed: true,
    runtimeNeed: "Revit for model reads and writes",
    resume: "document",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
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
  {
    key: "families",
    kind: "work",
    needs: "project",
    path: "/families",
    title: "Families",
    label: "Family Foundry",
    icon: "Table2",
    category: "Build / audit families",
    blurb: "Audit and reconcile loaded family parameters",
    aliases: ["audit", "parameters"],
    exposure: "Main",
    listed: true,
    runtimeNeed: "Revit for model actions",
    resume: "document",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
    panes: {
      main: {
        title: "Families",
        purpose: "Audit family values",
      },
    },
  },
  {
    key: "fans",
    product: "fans",
    kind: "work",
    needs: "project",
    path: "/fans",
    title: "Fans",
    label: "Fan ESP",
    icon: "Wind",
    category: "Calculate loads & airflow",
    blurb: "Inspect fan paths, inputs and pressure requirements",
    aliases: ["fan", "ESP", "pressure"],
    exposure: "Main",
    listed: true,
    runtimeNeed: "Revit for model reads and writes",
    resume: "document",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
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
  {
    key: "home",
    kind: "static",
    needs: "nothing",
    path: "/",
    title: "Home",
    label: "Home",
    icon: "House",
    category: "Start / open work",
    blurb: "Find tools and resume open work",
    aliases: [],
    exposure: "Main",
    listed: false,
    runtimeNeed: "Host activity and tool directory",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: "compact",
    },
    panes: {
      main: {
        title: "Home",
        purpose: "Find tools and inspect activity",
      },
    },
  },
  {
    key: "machine-controls",
    kind: "read",
    needs: "nothing",
    path: "/machine-controls",
    title: "Machine",
    label: "Machine",
    icon: "Server",
    category: "Start / open work",
    blurb: "Revit lifecycle and document commands for the Register desk",
    aliases: [],
    exposure: "Main",
    listed: false,
    runtimeNeed: "Host document discovery and Revit lifecycle",
    satellites: [],
    surfaces: {
      web: false,
      pwa: false,
      tray: false,
    },
    panes: {
      controls: {
        title: "Machine",
        purpose: "Hold the desk’s Revit controls",
      },
    },
  },
  {
    key: "ops",
    kind: "read",
    needs: "nothing",
    path: "/ops",
    title: "Ops",
    label: "Host API",
    icon: "Terminal",
    category: "Explore / maintain",
    blurb: "Inspect catalog operations and original action receipts",
    aliases: ["host", "api", "operations", "playground"],
    exposure: "Preview",
    listed: true,
    runtimeNeed: "Host; Revit depends on the operation",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
    panes: {
      main: {
        title: "Ops",
        purpose: "Inspect requests, read results and control original receipts",
      },
    },
  },
  {
    key: "page",
    kind: "read",
    needs: "nothing",
    path: "/page",
    title: "Page",
    label: "Page",
    icon: "PanelsTopLeft",
    category: "Start / open work",
    blurb: "Open a Page on a document",
    aliases: ["pages", "page"],
    exposure: "Main",
    listed: false,
    runtimeNeed: "Host; a document when the Page declares one",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
    panes: {
      main: {
        title: "Page",
        purpose: "Show a Page on its document",
      },
    },
  },
  {
    key: "pods",
    kind: "work",
    needs: "nothing",
    path: "/pods",
    title: "Pods",
    label: "Pods",
    icon: "Settings2",
    category: "Ask / automate",
    blurb: "Author a Pod member and inspect its runs.",
    aliases: ["Pods"],
    exposure: "Preview",
    listed: true,
    runtimeNeed: "Host catalogue; Revit depends on the pod",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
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
  {
    key: "rooms",
    product: "rooms",
    kind: "work",
    needs: "project",
    path: "/rooms",
    title: "Rooms",
    label: "Rooms",
    icon: "LayoutGrid",
    category: "Calculate loads & airflow",
    blurb: "Partition a plan into rooms and state each room's fields",
    aliases: ["room", "zone", "space", "partition"],
    exposure: "Main",
    listed: true,
    runtimeNeed: "Revit for model reads and writes",
    resume: "document",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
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
  {
    key: "settings",
    kind: "read",
    needs: "nothing",
    path: "/settings",
    title: "Settings",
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
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: "compact",
    },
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
  {
    key: "takeoffs",
    product: "rooms",
    kind: "work",
    needs: "project",
    path: "/takeoffs",
    title: "View adoption",
    label: "Manual J",
    icon: "Map",
    category: "Calculate loads & airflow",
    blurb: "Adopt zoning regions from chosen views.",
    aliases: ["manual", "j", "loads", "rhvac", "zones"],
    exposure: "Main",
    listed: true,
    runtimeNeed: "Revit for model actions; browsing saved data is separate",
    resume: "document",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
    panes: {
      adoption: {
        title: "View adoption",
        purpose: "Choose plans and stage designer region names and system tags",
      },
    },
  },
  {
    key: "versions",
    kind: "static",
    needs: "nothing",
    path: "/versions",
    title: "Versions",
    label: "Versions",
    icon: "GitBranch",
    category: "Inspect changes",
    blurb: "Compare changes on a siding with the main model.",
    aliases: ["sidings", "compare"],
    exposure: "Main",
    listed: true,
    runtimeNeed: "Browser",
    satellites: [],
    surfaces: {
      web: "full",
      pwa: "full",
      tray: false,
    },
    panes: {
      versions: {
        title: "Versions",
        purpose: "See how model versions and sidings fit together",
      },
    },
  },
] as const satisfies readonly RouteManifestEntry[];

export type RouteKey = (typeof routeManifest)[number]["key"];
