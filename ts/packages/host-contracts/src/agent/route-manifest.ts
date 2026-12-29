import { z } from "zod";
import { listSearchKey, listSearchSchema } from "./list-search.ts";
import { codecOf, field, text, type RouteDeclaration } from "./route-field.ts";
import { focusSelectionSchema, subjectSchema, type Immutable } from "./route-types.ts";
import { threadListFields } from "./routes/shared.ts";
import { picturePoseSchemas as pose } from "./slots/picture.ts";

const set = <S extends z.ZodType>(schema: S) => ({
  schema,
  agent: "set" as const,
  codec: codecOf(schema),
});
const selected = {
  schema: focusSelectionSchema,
  codec: codecOf(focusSelectionSchema),
  document: true,
} as const;
const subject = (limit: number) => subjectSchema(limit).default({ kind: "ids", ids: [] });
const opened = (limit: number) =>
  ({ ...set(subject(limit)), document: true, subject: true }) as const;
const blank = z.string().default("");
const search = set(listSearchKey());
const nameSort = set(z.enum(["", "name"]).default(""));
const fanSearch = set(listSearchSchema.default({ keywords: "", pills: [], v: 1 }));
const viewport: z.ZodType<Immutable<z.output<typeof pose.viewport>>> = pose.viewport;
const pictureFields = {
  contextRadiusFt: set(pose.contextRadiusFt),
  sceneView: {
    ...set(pose.sceneView),
    onSubject: (view: unknown) => ({ ...pose.sceneView.parse(view), section: null }),
  },
  viewport: { ...set(viewport), onSubject: () => null },
  context: set(pose.context),
  layers: set(pose.layers),
  encoding: set(pose.encoding),
  picture: set(pose.picture),
};
const declaredFields = { policy: "Use the route fields as declared." };

const APP_TASKS = [
  "Start / open work",
  "Build / audit families",
  "Calculate loads & airflow",
  "Coordinate model data",
  "Ask / automate",
  "Explore / maintain",
] as const;
type AppTask = (typeof APP_TASKS)[number] | "Inspect changes";

type RouteKind = "static" | "read" | "work";
type RouteMount = "full" | "compact" | false;

export interface RouteManifestEntry {
  readonly key: ManifestRouteKey;
  readonly product?: string;
  readonly kind: RouteKind;
  readonly needs: "nothing" | "project";
  readonly path: string;
  readonly title: string;
  readonly label: string;
  readonly icon: string;
  readonly category: AppTask;
  readonly blurb: string;
  readonly aliases: readonly string[];
  readonly exposure: "Main" | "Preview" | "Archive";
  readonly listed: boolean;
  readonly runtimeNeed: string;
  readonly resume?: "document";
  readonly satellites: readonly { readonly to: string; readonly label: string }[];
  readonly surfaces: Readonly<Record<"web" | "pwa" | "tray", RouteMount>>;
  readonly panes: Readonly<Record<string, { readonly title: string; readonly purpose: string }>>;
}

type ManifestMetadata = Omit<RouteManifestEntry, "key" | "path" | "title" | "satellites"> &
  Partial<Pick<RouteManifestEntry, "satellites">>;

type BuiltinRoute = RouteDeclaration & {
  manifest?: ManifestMetadata;
  placePolicy?: "none" | "singleton" | { subject: string };
  launchName?: string;
};

const fullWindow = { web: "full", pwa: "full", tray: false } as const;
const compactTray = { ...fullWindow, tray: "compact" } as const;
const noMount = { web: false, pwa: false, tray: false } as const;

export const routeDeclarations = {
  "change-picture": {
    fields: {},
    path: "/change-picture",
    title: "Change picture",
    placePolicy: "none",
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Change picture",
      icon: "GitCompareArrows",
      category: "Inspect changes",
      blurb: "One frame of the same element from two commits.",
      aliases: [
        "change",
        "before",
        "after",
        "diff",
        "what moved",
        "before and after picture",
        "what changed in this view",
      ],
      exposure: "Main",
      listed: false,
      runtimeNeed: "Host; both retained scenes",
      surfaces: fullWindow,
      panes: {
        picture: {
          title: "Change picture",
          purpose: "Show one element before and after, from retained scenes",
        },
      },
    },
  },
  captures: {
    fields: { before: set(blank), after: set(blank), selected },
    path: "/captures",
    title: "Captures",
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Captures",
      icon: "Images",
      category: "Inspect changes",
      blurb: "Compare two kept pictures of the same view",
      aliases: [
        "captures",
        "pictures",
        "before",
        "after",
        "kept pictures",
        "compare two pictures",
        "screenshots",
      ],
      exposure: "Main",
      listed: false,
      runtimeNeed: "Host; the kept pictures the address names",
      surfaces: noMount,
      panes: {
        captures: {
          title: "Captures",
          purpose: "Show two kept pictures of one view side by side",
        },
      },
    },
  },
  chat: {
    fields: {
      threadSearch: field(
        threadListFields.threadSearch.schema,
        {},
        threadListFields.threadSearch.codec,
      ),
      threadSort: field(threadListFields.threadSort.schema, {}),
      turn: field(z.int().positive().optional(), {}),
      prompt: field(text(), { share: false }),
      selected,
    },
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
      aliases: ["chat", "agent", "assistant", "threads", "ask pea", "conversation"],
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
  compare: {
    fields: {},
    path: "/compare",
    title: "Compare",
    placePolicy: "none",
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Compare",
      icon: "Columns2",
      category: "Inspect changes",
      blurb: "Two sides of one document by actual Work values and measurements.",
      aliases: [
        "compare",
        "decision",
        "alternative",
        "history point",
        "options",
        "compare two sides",
        "which is better",
        "side by side",
      ],
      exposure: "Main",
      listed: false,
      runtimeNeed: "Host; the History points and alternatives the address names",
      surfaces: fullWindow,
      panes: {
        compare: {
          title: "Compare",
          purpose: "Compare a History point, an alternative revision or today, side by side",
        },
      },
    },
  },
  crossing: {
    fields: {},
    path: "/crossing",
    title: "Crossing",
    placePolicy: "none",
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Crossing",
      icon: "Crosshair",
      category: "Coordinate model data",
      blurb: "Pin a crossing on one dated Space picture.",
      aliases: [
        "crossing",
        "clearance",
        "pin",
        "space",
        "clash location",
        "where it crosses",
        "pin a clash",
      ],
      exposure: "Main",
      listed: false,
      runtimeNeed: "Host; the retained scene the address names",
      surfaces: fullWindow,
      panes: {
        picture: {
          title: "Crossing",
          purpose: "Pin a crossing on a dated Space picture, or reopen a saved pin",
        },
      },
    },
  },
  "design-system": {
    fields: { selected },
    agent: declaredFields,
    path: "/design-system",
    title: "Design System",
    manifest: {
      kind: "static",
      needs: "nothing",
      label: "Design language",
      icon: "Palette",
      category: "Explore / maintain",
      blurb: "Live tokens, kit primitives, the editor and the Revit facsimile",
      aliases: ["Design", "language", "ui kit", "components", "styles"],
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
    fields: {
      shape: set(z.enum(["round", "rect"]).default("round")),
      a: set(z.number().default(12)),
      b: set(z.number().default(8)),
      cfm: set(z.number().default(1000)),
      length: set(z.number().default(100)),
      roughness: set(z.number().default(0.0003)),
      density: set(z.number().default(0.075)),
      face: set(z.enum(["commercial", "residential"]).default("commercial")),
      selected,
    },
    agent: declaredFields,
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
      aliases: [
        "friction",
        "airflow",
        "pressure",
        "calculator",
        "friction chart",
        "ductulator",
        "duct calculator",
        "friction rate",
        "velocity",
        "equivalent diameter",
        "duct size",
        "what size duct",
        "trunk size",
        "bigger return",
        "without revit",
      ],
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
    fields: {
      ...pictureFields,
      fan: {
        ...set(
          z
            .object({ uniqueId: z.string().min(1), portIndex: z.int().nonnegative() })
            .nullable()
            .default(null),
        ),
        document: true,
      },
      system: opened(512),
      stage: set(z.enum(["network"]).default("network")),
      systemSearch: search,
      systemSort: set(z.enum(["", "name", "loss"]).default("")),
      treeSearch: search,
      treeSort: nameSort,
      rulingSearch: search,
      rulingSort: set(z.enum(["", "name", "status"]).default("")),
      selected,
    },
    agent: { policy: "Choose system through system, using the module's local identities." },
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
      aliases: [
        "duct",
        "pressure",
        "airflow",
        "systems",
        "duct systems",
        "pressure drop",
        "pdrop",
        "static pressure",
        "esp",
        "duct losses",
        "duct sizes",
        "critical path",
        "fittings",
        "open ends",
      ],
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
    fields: { readId: set(blank), focus: set(blank), selected },
    agent: declaredFields,
    path: "/families",
    title: "Families",
    manifest: {
      kind: "work",
      needs: "project",
      label: "Family Foundry",
      icon: "Table2",
      category: "Build / audit families",
      blurb: "Audit and reconcile loaded family parameters",
      aliases: [
        "audit",
        "parameters",
        "families",
        "family parameters",
        "family types",
        "loaded families",
        "type parameters",
      ],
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
    fields: {
      ...pictureFields,
      fan: opened(Number.MAX_SAFE_INTEGER),
      stage: set(z.enum(["calc"]).default("calc")),
      inputSearch: fanSearch,
      inputSort: nameSort,
      rosterSearch: fanSearch,
      rosterSort: nameSort,
      calcPath: set(blank),
      selected,
    },
    agent: { policy: "Choose fan through fan, using the module's local identities." },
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
      aliases: [
        "fan",
        "ESP",
        "pressure",
        "fan static",
        "external static",
        "airflow",
        "cfm",
        "terminal airflow",
        "diffuser",
        "grille",
        "supply",
        "return",
        "exhaust",
        "fan path",
        "unit",
      ],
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
    fields: { selected },
    agent: declaredFields,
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
      aliases: ["home", "start", "tools list", "resume", "what can I open"],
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
    fields: {
      draft: field(
        z
          .object({
            doc: z.string().nullable(),
            target: z.string().nullable(),
            year: z.int().nullable(),
            owner: z.enum(["you", "pea"]),
            addins: z.enum(["on", "off"]),
            detach: z.boolean(),
            links: z.enum(["refuse", "allow"]),
          })
          .default({
            doc: null,
            target: null,
            year: null,
            owner: "you",
            addins: "on",
            detach: false,
            links: "refuse",
          }),
        {},
      ),
      table: field(
        z
          .object({
            query: z.string(),
            sorts: z.array(z.object({ key: z.string(), dir: z.enum(["asc", "desc"]) })),
            hiddenColumns: z.array(z.string()).optional(),
          })
          .default({ query: "", sorts: [] }),
        {},
      ),
      selected,
    },
    path: "/machine-controls",
    title: "Machine",
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Machine",
      icon: "Server",
      category: "Start / open work",
      blurb: "Revit lifecycle and document commands for the Register desk",
      aliases: ["machine", "revit sessions", "open documents", "start revit"],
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
    fields: { actionId: field(blank, {}), op: field(subject(1), {}), selected },
    path: "/ops",
    title: "Ops",
    manifest: {
      kind: "read",
      needs: "nothing",
      label: "Host API",
      icon: "Terminal",
      category: "Explore / maintain",
      blurb: "Inspect catalog operations and original action receipts",
      aliases: ["host", "api", "operations", "playground", "receipts", "what ran"],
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
    fields: {
      query: set(z.record(z.string(), z.string()).default({})),
      fragment: set(blank),
      page: set(subject(1)),
      selected,
    },
    agent: { policy: "Choose Page through page, using the module's local identities." },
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
      aliases: ["pages", "page", "open a page", "diagram", "live tool"],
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
    fields: {
      runs: set(z.enum(["member", "pod"]).default("member")),
      view: set(z.enum(["all", "schedules", "schedule-capture", "families"]).default("all")),
      member: set(subject(1)),
      selected,
    },
    agent: { policy: "Choose member through member, using the module's local identities." },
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
      aliases: ["Pods", "tools", "edit a tool", "pod file", "tool settings", "runs"],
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
    fields: {
      ...pictureFields,
      view: { ...set(blank), document: true },
      room: opened(Number.MAX_SAFE_INTEGER),
      selected,
    },
    agent: { policy: "Choose room through room, using the module's local identities." },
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
      aliases: [
        "room",
        "zone",
        "space",
        "partition",
        "rooms",
        "room airflow",
        "room cfm",
        "ceiling height",
        "room names",
        "room type",
        "loads",
      ],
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
        house: {
          title: "House",
          purpose: "Match every room to a load report and accept its airflow",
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
  schedules: {
    fields: { schedule: { ...set(blank), document: true }, selected },
    path: "/schedules",
    title: "Sheet",
    manifest: {
      product: "schedules",
      kind: "work",
      needs: "project",
      label: "Sheet",
      icon: "Table2",
      category: "Coordinate model data",
      blurb: "Open a schedule and stage edits to its cells",
      aliases: [
        "schedule",
        "schedules",
        "sheet",
        "table",
        "open a schedule",
        "edit schedule cells",
        "fill in a schedule",
        "spreadsheet",
      ],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Revit for model reads and writes",
      resume: "document",
      satellites: [{ to: "/sheet", label: "sheet" }],
      surfaces: fullWindow,
      panes: {
        sheet: {
          title: "Sheet",
          purpose: "Read and edit one schedule's rows",
        },
      },
    },
  },
  "session-admin": {
    path: "/session-admin",
    title: "Sessions",
    fields: { session: field(text(), {}) },
  },
  settings: {
    fields: {
      lane: set(z.string().optional()),
      section: set(
        z
          .enum(["none", "revit", "update", "share", "pea", "host", "notices", "appearance"])
          .optional(),
      ),
      session: set(blank),
      selected,
    },
    agent: declaredFields,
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
        "settings",
        "firm standards",
        "project settings",
        "defaults",
        "options",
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
  standards: {
    fields: {
      standard: set(blank),
      schedule: { ...set(blank), document: true },
      selected,
    },
    path: "/standards",
    title: "Standards",
    manifest: {
      kind: "work",
      needs: "project",
      label: "Standards",
      icon: "ListChecks",
      category: "Coordinate model data",
      blurb: "Compare a project schedule with a firm standard and update it in place",
      aliases: ["standard", "schedule standard", "firm"],
      exposure: "Main",
      listed: false,
      runtimeNeed: "Revit for model reads and writes",
      surfaces: noMount,
      panes: {
        standards: {
          title: "Standards",
          purpose: "Preview and apply a standard to one schedule",
        },
      },
    },
  },
  sizing: {
    fields: { unit: opened(512), unitSearch: search, unitSort: nameSort, selected },
    agent: { policy: "Choose unit through unit, using the module's local identities." },
    path: "/sizing",
    title: "Sizing",
    manifest: {
      product: "sizing",
      kind: "work",
      needs: "project",
      label: "Equipment sizing",
      icon: "Gauge",
      category: "Calculate loads & airflow",
      blurb: "Choose equipment against the load report and write it to Revit",
      aliases: [
        "manual s",
        "equipment",
        "capacity",
        "tonnage",
        "sizing",
        "equipment sizing",
        "unit selection",
        "sensible",
        "latent",
        "pick a unit",
        "cut sheet",
      ],
      exposure: "Main",
      listed: true,
      runtimeNeed: "Revit for model reads and writes",
      resume: "document",
      surfaces: fullWindow,
      panes: {
        units: { title: "Units", purpose: "Match report systems to units and see what is short" },
        unit: { title: "Unit", purpose: "Compare one unit with its loads and record a choice" },
        write: { title: "Write", purpose: "Compare recorded values with Revit and write them" },
      },
    },
  },
  takeoffs: {
    fields: {
      views: { ...set(z.array(z.string()).default([])), document: true },
      capture: set(blank),
      selected,
    },
    agent: declaredFields,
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
      aliases: [
        "manual",
        "j",
        "loads",
        "rhvac",
        "zones",
        "regions",
        "zones from views",
        "adopt",
        "filled regions",
      ],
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
    fields: { selected },
    path: "/versions",
    title: "Versions",
    manifest: {
      kind: "static",
      needs: "nothing",
      label: "Versions",
      icon: "GitBranch",
      category: "Inspect changes",
      blurb: "Compare changes on a siding with the main model.",
      aliases: [
        "sidings",
        "compare",
        "versions",
        "compare with the main model",
        "branch",
        "what is different",
      ],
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

export const routeManifest = Object.entries(routeDeclarations).flatMap(([key, route]) =>
  "manifest" in route
    ? [{ satellites: [], ...route.manifest, key, path: route.path, title: route.title }]
    : [],
) as readonly ManifestEntry[];
