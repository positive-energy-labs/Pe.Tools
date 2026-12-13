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
