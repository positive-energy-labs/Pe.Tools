import type { PaneArrangement, RouteGraphWire } from "@pe/agent-contracts";
import { routeManifest } from "@pe/agent-contracts/route-manifest";
import { graphTeaching } from "@pe/kit";
import { arrange } from "../frame/arrange";

/**
 * How each plain file route (ADR 0067, Contract 3) lays out the panes the Route Manifest names:
 * where a pane sits, whether the pane scrolls its body or the body fills it, and the actions
 * Tutorial names in it. The pane's title and purpose are the manifest's; nothing here draws.
 */
interface PlainPane extends PaneArrangement {
  /** `scroll`: the pane scrolls the body. `fill`: the body fills the pane and scrolls itself. */
  readonly body: "scroll" | "fill";
  /** The pane's actions, by key of the route's `verbs`. */
  readonly verbs?: readonly string[];
}
interface PlainRoute {
  readonly panes: Readonly<Record<string, PlainPane>>;
  readonly verbs?: RouteGraphWire["verbs"];
}

export const plainRoutes = {
  home: { panes: { main: { body: "scroll" } } },
  versions: { panes: { versions: { body: "scroll" } } },
  "design-system": { panes: { main: { body: "scroll" } } },
  page: { panes: { main: { body: "fill" } } },
  ops: {
    panes: { main: { body: "scroll", verbs: ["run", "action.read", "action.cancel"] } },
    verbs: {
      run: { entry: "ops.read", label: "Run read", effect: "SessionWrite", review: "none" },
      "action.read": {
        entry: "action.read",
        label: "Read receipt",
        effect: "Read",
        review: "none",
      },
      "action.cancel": {
        entry: "action.cancel",
        label: "Cancel action",
        effect: "SessionWrite",
        review: "none",
      },
    },
  },
  "duct-loss": {
    panes: {
      wheel: { body: "scroll" },
      inputs: { body: "scroll", column: "end", width: 320 },
      charts: { body: "scroll", height: 360 },
    },
  },
} as const satisfies Readonly<Record<string, PlainRoute>>;
export type PlainRouteKey = keyof typeof plainRoutes;

const manifestOf = (key: PlainRouteKey) => routeManifest.find((entry) => entry.key === key)!;

/** A plain route's layout and its panes' words, as the kit's layout view and Tutorial read them. */
export function plainLayout(key: PlainRouteKey) {
  const route: PlainRoute = plainRoutes[key];
  const words: Readonly<Record<string, { title: string; purpose: string }>> = manifestOf(key).panes;
  return {
    layout: arrange(route.panes),
    verbs: route.verbs ?? {},
    panes: Object.fromEntries(
      Object.entries(route.panes).map(([id, pane]) => {
        const named = words[id];
        if (!named) throw Error(`Route ${key}: the manifest names no pane ${id}`);
        return [
          id,
          { label: named.title, purpose: named.purpose, draws: [], verbs: [...(pane.verbs ?? [])] },
        ];
      }),
    ),
  };
}

/** What Tutorial (Alt+/) teaches at `pathname` before anything is measured; null off a plain route. */
export function plainTeaching(pathname: string) {
  const entry = routeManifest.find((route) => route.path === pathname);
  if (!entry || !Object.hasOwn(plainRoutes, entry.key)) return null;
  // `graphTeaching` is `declaredTeaching` over this layout's panes.
  return graphTeaching({ ...plainLayout(entry.key as PlainRouteKey), band: [] });
}
