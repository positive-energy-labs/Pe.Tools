import { historyOf } from "#/route/address-transport";
import { THREAD_TABS_MAX, routeAddress, routeOf, type Place } from "@pe/agent-contracts";
import {
  Activity,
  Suspense,
  createContext,
  memo,
  useContext,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { PaneErrorBoundary, PaneLoading } from "@pe/kit/lang/pane";
import {
  RouteActivity,
  RouteVisibility,
  type RouteActivityScope,
} from "@pe/web-kernel/route/activity";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { shellReadings } from "#/host/resource-stream";
import { publicRoutes } from "#/route/route-discovery";
import { currentLocation, rawQuery } from "#/route/url";
import { AdmissionScope } from "./admission-port";
import { createShellKernel, type PlacePublication, type RouteHandle } from "./kernel";
import { KernelContext } from "./kernel-scope";
import { currentFixture } from "@pe/web-kernel/shell/fixture-name";
import { localPlaces } from "./local-places";
import { placeOf, PublishedPlace, readHostPlaceTicket, sendHostPlace } from "./places-navigation";
import { reachedRouterEntry, routerEntryToken } from "@pe/web-kernel/shell/browser-address";
import type { AdmittedAddressPort } from "./typed-address";

export { useKernelFrame, useKernelRouteTarget, useTargetReader } from "./kernel-scope";
export { ShellNavigation, useShellNavigation } from "./places-navigation";

/** A `?fixture=` window is isolated from the host: it keeps its own Places (`localPlaces`). */
function windowPorts() {
  if (currentFixture() === null) return { readings: shellReadings(), sendPlace: sendHostPlace };
  const local = localPlaces();
  return { readings: shellReadings(local.stream), sendPlace: local.sendPlace };
}

export function ShellKernelRoot({
  children,
  ...given
}: {
  children: ReactNode;
  readings?: ReturnType<typeof shellReadings>;
  sendPlace?: Parameters<typeof createShellKernel>[0]["sendPlace"];
  placeTicket?: Parameters<typeof createShellKernel>[0]["placeTicket"];
}) {
  const router = useRouter();
  // ponytail: chosen once per load; `fixture` is retained on every in-app move, so it never flips.
  const [{ readings, sendPlace, placeTicket }] = useState(() => ({ ...windowPorts(), ...given }));
  const [kernel] = useState(() =>
    createShellKernel({
      sendPlace,
      placeTicket: placeTicket ?? (sendPlace === sendHostPlace ? readHostPlaceTicket : undefined),
      fixtureDocuments: sendPlace !== sendHostPlace,
    }),
  );
  useLayoutEffect(() => readings.subscribe(kernel.root.offer), [kernel, readings]);
  useLayoutEffect(() => {
    const reach = () => {
      const entry = reachedRouterEntry(historyOf(router).location.state);
      if (entry) kernel.root.reach(entry.id);
    };
    reach();
    return historyOf(router).subscribe(reach);
  }, [kernel, router]);
  const view = useSyncExternalStore(kernel.frame.subscribe, kernel.frame.view, kernel.frame.view);
  const snapshot = kernel.frame.read(view);
  if (!snapshot) throw Error("The shell did not mint its initial frame");
  return <KernelContext value={{ ...kernel, view, snapshot }}>{children}</KernelContext>;
}

/** Bind an unretained route to the same root as the dock. Retained routes already carry a lease. */
export function useRouteAddress(key: string, source: AdmittedAddressPort) {
  const root = useContext(KernelContext)?.root;
  const suppliedLease = useContext(AdmissionScope);
  const inherited = source.ownLease ? null : suppliedLease;
  const router = useRouter();
  const visible = useContext(RouteVisibility);
  const shown = useRef(visible);
  shown.current = visible;
  const lifetime = useMemo(() => ({ active: true }), [inherited, root, key, source]);
  const lease = useMemo(
    () =>
      inherited || !root
        ? null
        : root.attach(
            key,
            {
              entry: () => routerEntryToken(historyOf(router).location.state).id,
              current: () => lifetime.active && shown.current,
            },
            () => key,
          ),
    [inherited, root, key, source, router, lifetime],
  );
  const admission = inherited ?? lease;
  useInsertionEffect(
    () => () => {
      lifetime.active = false;
      if (lease) setTimeout(() => root?.retire(lease), 0);
    },
    [root, lease, lifetime],
  );
  const address = useMemo(() => {
    const current = () => lifetime.active && shown.current && (admission?.current() ?? true);
    let captured = source.read();
    return {
      ownLease: source.ownLease,
      current,
      read() {
        if (current()) captured = source.read();
        return new URLSearchParams(captured);
      },
      patch(fields) {
        if (current()) source.patch(fields);
      },
      view(search, visit) {
        if (current()) source.view(search, visit);
      },
      subscribe: (listener) =>
        source.subscribe(() => {
          if (!current()) return;
          captured = source.read();
          listener();
        }),
    } satisfies AdmittedAddressPort & { current(): boolean };
  }, [source, admission, lifetime]);
  return { address, admission, visible };
}

const PublicationScope = createContext<RouteHandle["publish"] | null>(null);

export function PlaceView({ view }: { view: PlacePublication }) {
  const publish = useContext(PublicationScope);
  useLayoutEffect(() => {
    publish?.(view);
  }, [publish, view]);
  return publish ? null : <PublishedPlace view={view} />;
}

interface RetainedRoute {
  key: string;
  /** The Place this pane draws: a retained pane is always one Place's. */
  id: string;
  route: string;
  source: string;
  visible: boolean;
  Component: ComponentType;
  scope: RouteActivityScope;
  dispose(): void;
}

/** A Place owns final disposal, including when an enclosing tools Activity folds. */
const RetainedPane = memo(function RetainedPane({
  entry,
  id,
  visible,
  renderRoute,
}: {
  entry: RetainedRoute;
  /** The entry's Place id, passed by value: the entry is mutated in place, so memo cannot see it. */
  id: string;
  visible: boolean;
  renderRoute: (body: ReactNode) => ReactNode;
}) {
  const root = useContext(KernelContext)?.root;
  const router = useRouter();
  const [lease] = useState(() =>
    root?.attach(
      entry.route,
      {
        entry: () => routerEntryToken(historyOf(router).location.state).id,
        current: entry.scope.current,
      },
      () => entry.id,
    ),
  );
  const disposal = useRef<ReturnType<typeof setTimeout> | null>(null);
  // FOOTGUN: Activity disconnects layout/passive effects, including this pane when tools fold.
  // Insertion lifetime follows actual removal. Defer disposal past the commit, never update
  // owner subscribers inside insertion cleanup. Guard: "folding the outer tools Activity".
  useInsertionEffect(() => {
    if (disposal.current) clearTimeout(disposal.current);
    return () => {
      disposal.current = setTimeout(() => {
        if (lease) root?.retire(lease);
        entry.dispose();
      }, 0);
    };
  }, [entry, lease, root]);
  const Component = entry.Component;
  return (
    <AdmissionScope value={lease ?? null}>
      <PublicationScope value={lease?.publish ?? null}>
        <RouteActivity.Provider value={entry.scope}>
          <RouteVisibility.Provider value={visible}>
            <div
              className="size-full min-h-0 min-w-0 overflow-auto"
              data-route-tab={id}
              hidden={!visible}
              inert={!visible}
            >
              <Activity mode={visible ? "visible" : "hidden"}>
                <PaneErrorBoundary>
                  <Suspense fallback={<PaneLoading what="route" />}>
                    {renderRoute(<Component />)}
                  </Suspense>
                </PaneErrorBoundary>
              </Activity>
            </div>
          </RouteVisibility.Provider>
        </RouteActivity.Provider>
      </PublicationScope>
    </AdmissionScope>
  );
});

/**
 * Retain only visited leaf components, one per Place. A retained Outlet would follow the active
 * router. A Place route with no Place yet (an opener the host has not answered) draws no page:
 * it has no fields to show or edit.
 */
export function RetainedRoutes({
  route,
  active,
  opening,
  tabs,
  ready,
  renderRoute,
}: {
  route: string | null;
  active: { id: string } | null;
  opening: boolean;
  tabs: readonly Place[];
  ready: boolean;
  renderRoute: (body: ReactNode) => ReactNode;
}) {
  const router = useRouter();
  useSyncExternalStore(publicRoutes.subscribe, publicRoutes.revision, publicRoutes.revision);
  const location = useRouterState({ select: (state) => state.location });
  const selectedId = active?.id ?? null;
  const retained = useRef<RetainedRoute[]>([]);
  for (const entry of retained.current) entry.visible = false;
  retained.current = retained.current.filter(
    (entry) =>
      (routeOf(entry.route) || publicRoutes.declaration(entry.route)) &&
      (!ready || entry.id === selectedId || tabs.some((tab) => tab.id === entry.id)),
  );
  if (route && selectedId) {
    const builtin = routeOf(route);
    const pathname =
      publicRoutes.declaration(route)?.address ??
      (builtin ? routeAddress(builtin).path : location.pathname);
    // N-03: retain codec text before resolving Page/target. Router-decoded JSON was dropped by
    // the Place's string-only address capture, retiring its document/Work when Activity hid it.
    const search = Object.freeze(Object.fromEntries(rawQuery(router)));
    const source = JSON.stringify(fixtureName(search));
    let entry = retained.current.find((item) => item.route === route && item.id === selectedId);
    if (entry && entry.source !== source) {
      retained.current = retained.current.filter((item) => item !== entry);
      entry = undefined;
    }
    if (!entry) {
      const Component = Object.values(router.routesById).find(
        (entry) =>
          !entry.isRoot &&
          (entry.fullPath === pathname ||
            router.matchRoutes(location).some((match) => match.routeId === entry.id)),
      )?.options.component;
      if (!Component) throw Error(`No route component registered for ${pathname}`);
      const owners = new Set<{ dispose(): void }>();
      const disposed = new WeakSet<object>();
      const disposeOwner = (owner: { dispose(): void }) => {
        if (disposed.has(owner)) return;
        disposed.add(owner);
        owner.dispose();
      };
      const next: RetainedRoute = {
        key: crypto.randomUUID(),
        id: selectedId,
        route,
        source,
        visible: true,
        Component,
        scope: {
          pathname,
          search,
          // Current while the window's address shows this Place.
          current: () => {
            if (!next.visible) return false;
            const at = currentLocation(router);
            return (
              at.pathname === pathname && placeOf(historyOf(router).location.search) === next.id
            );
          },
          retain: (owner) => {
            owners.add(owner);
          },
          retire: (owner) => {
            owners.delete(owner);
            disposeOwner(owner);
          },
        },
        dispose: () => {
          next.visible = false;
          for (const owner of owners) disposeOwner(owner);
          owners.clear();
        },
      };
      // Typed/deep links can arrive before the host refuses an extra tab. Keep memory bounded too.
      retained.current = retained.current.slice(-(THREAD_TABS_MAX - 1));
      retained.current.push(next);
      entry = next;
    }
    entry.visible = true;
    entry.scope.search = search;
  }
  return (
    <>
      {route && !selectedId && opening ? <p role="status">Opening this Place…</p> : null}
      {retained.current.map((entry) => (
        <RetainedPane
          key={entry.key}
          entry={entry}
          id={entry.id}
          visible={entry.visible}
          renderRoute={renderRoute}
        />
      ))}
    </>
  );
}
