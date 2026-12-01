// Generated from web route graphs by codegen:routes.
import type { RouteDirectory } from "../route-graph.ts";
export const routeDirectory: readonly {key: string; product?: string; directory: RouteDirectory}[] = [
  {
    "key": "chat",
    "directory": {
      "label": "Workbench",
      "icon": "MessageSquare",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": "compact"
      },
      "aliases": [
        "chat",
        "agent",
        "assistant",
        "threads"
      ],
      "runtimeNeed": "Chat requires Tools. Some tasks also require Revit.",
      "listed": true,
      "satellites": [],
      "path": "/pea",
      "title": "Pea",
      "category": "Ask / automate",
      "blurb": "The Pea agent workbench."
    }
  },
  {
    "key": "design-system",
    "directory": {
      "label": "Design language",
      "icon": "Palette",
      "exposure": "Preview",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "Design",
        "language"
      ],
      "runtimeNeed": "Browser component catalogue",
      "listed": true,
      "satellites": [
        {
          "to": "/design-system/band",
          "label": "band"
        },
        {
          "to": "/design-system/list",
          "label": "list"
        },
        {
          "to": "/design-system/arming",
          "label": "arming"
        },
        {
          "to": "/design-system/popovers",
          "label": "popovers"
        },
        {
          "to": "/design-system/swatch",
          "label": "swatch"
        },
        {
          "to": "/design-system/revit",
          "label": "revit"
        },
        {
          "to": "/design-system/lanes-guidance",
          "label": "lanes-guidance"
        }
      ],
      "path": "/design-system",
      "title": "Design System",
      "category": "Explore / maintain",
      "blurb": "Production design language, laws and component specimens"
    }
  },
  {
    "key": "duct-loss",
    "product": "ducts",
    "directory": {
      "label": "Duct friction",
      "icon": "Wind",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "friction",
        "airflow",
        "pressure",
        "calculator"
      ],
      "runtimeNeed": "Host calculation",
      "listed": true,
      "satellites": [],
      "path": "/duct-loss",
      "title": "Duct Loss",
      "category": "Calculate loads & airflow",
      "blurb": "Calculate duct friction with intermediate terms beside the equation"
    }
  },
  {
    "key": "duct-systems",
    "product": "duct-systems",
    "directory": {
      "label": "Pressure drop",
      "icon": "Wind",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "duct",
        "pressure",
        "airflow",
        "systems"
      ],
      "runtimeNeed": "Revit for model reads and writes",
      "listed": true,
      "satellites": [],
      "resume": "document",
      "path": "/duct-systems",
      "title": "Ducts",
      "category": "Calculate loads & airflow",
      "blurb": "Review duct systems, stage inputs and rulings, and plan writes to Revit"
    }
  },
  {
    "key": "families",
    "directory": {
      "label": "Family Foundry",
      "icon": "Table2",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "audit",
        "parameters"
      ],
      "runtimeNeed": "Revit for model actions",
      "listed": true,
      "satellites": [],
      "resume": "document",
      "path": "/families",
      "title": "Families",
      "category": "Build / audit families",
      "blurb": "Audit and reconcile loaded family parameters"
    }
  },
  {
    "key": "fans",
    "product": "fans",
    "directory": {
      "label": "Fan ESP",
      "icon": "Wind",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "fan",
        "ESP",
        "pressure"
      ],
      "runtimeNeed": "Revit for model reads and writes",
      "listed": true,
      "satellites": [],
      "resume": "document",
      "path": "/fans",
      "title": "Fans",
      "category": "Calculate loads & airflow",
      "blurb": "Inspect fan paths, inputs and pressure requirements"
    }
  },
  {
    "key": "home",
    "directory": {
      "label": "Home",
      "icon": "House",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": "compact"
      },
      "aliases": [],
      "runtimeNeed": "Host activity and tool directory",
      "listed": false,
      "satellites": [],
      "path": "/",
      "title": "Home",
      "category": "Start / open work",
      "blurb": "Find tools and resume open work"
    }
  },
  {
    "key": "machine-controls",
    "directory": {
      "label": "Machine",
      "icon": "Server",
      "exposure": "Main",
      "surfaces": {
        "web": false,
        "pwa": false,
        "tray": false
      },
      "aliases": [],
      "runtimeNeed": "Host document discovery and Revit lifecycle",
      "listed": false,
      "satellites": [],
      "path": "/machine-controls",
      "title": "Machine",
      "category": "Start / open work",
      "blurb": "Revit lifecycle and document commands for the Register desk"
    }
  },
  {
    "key": "ops",
    "directory": {
      "label": "Host API",
      "icon": "Terminal",
      "exposure": "Preview",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "host",
        "api",
        "operations",
        "playground"
      ],
      "runtimeNeed": "Host; Revit depends on the operation",
      "listed": true,
      "satellites": [],
      "path": "/ops",
      "title": "Ops",
      "category": "Explore / maintain",
      "blurb": "Inspect catalog operations and original action receipts"
    }
  },
  {
    "key": "page",
    "directory": {
      "label": "Page",
      "icon": "PanelsTopLeft",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "pages",
        "page"
      ],
      "runtimeNeed": "Host; a document when the Page declares one",
      "listed": false,
      "satellites": [],
      "path": "/page",
      "title": "Page",
      "category": "Start / open work",
      "blurb": "Open a Page on a document"
    }
  },
  {
    "key": "pods",
    "directory": {
      "label": "Pods",
      "icon": "Settings2",
      "exposure": "Preview",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "Pods"
      ],
      "runtimeNeed": "Host catalogue; Revit depends on the pod",
      "listed": true,
      "satellites": [],
      "path": "/pods",
      "title": "Pods",
      "category": "Ask / automate",
      "blurb": "Author a Pod member and inspect its runs."
    }
  },
  {
    "key": "rooms",
    "product": "rooms",
    "directory": {
      "label": "Rooms",
      "icon": "LayoutGrid",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "room",
        "zone",
        "space",
        "partition"
      ],
      "runtimeNeed": "Revit for model reads and writes",
      "listed": true,
      "satellites": [],
      "resume": "document",
      "path": "/rooms",
      "title": "Rooms",
      "category": "Calculate loads & airflow",
      "blurb": "Partition a plan into rooms and state each room's fields"
    }
  },
  {
    "key": "settings",
    "directory": {
      "label": "Settings",
      "icon": "Settings2",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": "compact"
      },
      "aliases": [
        "machine",
        "Revit",
        "update",
        "share",
        "providers",
        "approvals",
        "host",
        "theme",
        "preferences"
      ],
      "runtimeNeed": "Host machine configuration",
      "listed": true,
      "satellites": [],
      "path": "/settings",
      "title": "Settings",
      "category": "Explore / maintain",
      "blurb": "This machine and every route's user settings"
    }
  },
  {
    "key": "takeoffs",
    "product": "rooms",
    "directory": {
      "label": "Manual J",
      "icon": "Map",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "manual",
        "j",
        "loads",
        "rhvac",
        "zones"
      ],
      "runtimeNeed": "Revit for model actions; browsing saved data is separate",
      "listed": true,
      "satellites": [],
      "resume": "document",
      "path": "/takeoffs",
      "title": "View adoption",
      "category": "Calculate loads & airflow",
      "blurb": "Adopt zoning regions from chosen views."
    }
  },
  {
    "key": "versions",
    "directory": {
      "label": "Versions",
      "icon": "GitBranch",
      "exposure": "Main",
      "surfaces": {
        "web": "full",
        "pwa": "full",
        "tray": false
      },
      "aliases": [
        "sidings",
        "compare"
      ],
      "runtimeNeed": "Browser",
      "listed": true,
      "satellites": [],
      "path": "/versions",
      "title": "Versions",
      "category": "Inspect changes",
      "blurb": "Compare changes on a siding with the main model."
    }
  }
];
