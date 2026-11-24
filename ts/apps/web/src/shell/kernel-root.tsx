import { THREAD_TABS_MAX, routeAddress, routeOf, type ThreadTab } from "@pe/agent-contracts";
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
  useRouteActivity,
  type RouteActivityScope,
} from "@pe/web-kernel/route/activity";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { shellReadings } from "#/host/resource-stream";
import { publicRoutes } from "#/route/route-discovery";
import { currentLocation, rawQuery } from "#/route/url";
import { AdmissionScope } from "./admission-port";
import { createShellKernel, type PlacePublication, type RouteHandle } from "./kernel";
import { KernelContext } from "./kernel-scope";
import {
  historyOf,
  PublishedPlace,
  restorePlaceFocus,
  saveHostFields,
  saveHostPlaces,
} from "./places-navigation";
import { reachedRouterEntry, routerEntryToken } from "./router-entry-history";
import type { AdmittedAddressPort } from "./typed-address";

export { useKernelFrame, useKernelRouteTarget, useTargetReader } from "./kernel-scope";
export { RestoreShellPage, ShellNavigation, useShellNavigation } from "./places-navigation";

export function ShellKernelRoot({
  children,
  readings = shellReadings(),
  savePlaces = saveHostPlaces,
}: {
  children: ReactNode;
  readings?: ReturnType<typeof shellReadings>;
  savePlaces?: Parameters<typeof createShellKernel>[0]["savePlaces"];
}) {
  const router = useRouter();
  const [kernel] = useState(() =>
    createShellKernel({
      savePlaces,
      saveFields: savePlaces === saveHostPlaces ? saveHostFields : undefined,
    }),
  );
  useLayoutEffect(() => {
    restorePlaceFocus(kernel.root);
    return readings.subscribe(kernel.root.offer);
  }, [kernel, readings]);
  useLayoutEffect(() => {
    const reach = () => {
      const entry = reachedRouterEntry(router.history.location.state);
      if (entry) kernel.root.reach(entry.id);
    };
    reach();
    return router.history.subscribe(reach);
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
  const scope = useRouteActivity();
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
              // The hosted entry drives admission while the containing router entry grants custody.
              entry: () =>
                source.ownLease
                  ? routerEntryToken(router.history.location.state).id
                  : source.historyEntry().token,
              current: () => lifetime.active && shown.current,
              localHistory: source.ownLease ? source : undefined,
            },
            () => key,
          ),
    [inherited, root, key, source, router, lifetime],
  );
  const admission = inherited ?? lease ?? undefined;
  useInsertionEffect(
    () => () => {
      lifetime.active = false;
      if (lease) setTimeout(() => root?.retire(lease), 0);
    },
    [root, lease, lifetime],
  );
  const address = useMemo(() => {
    const current = () => lifetime.active && shown.current && (admission?.current() ?? true);
    let captured = scope
      ? new URLSearchParams(
          Object.entries(scope.search).filter(
            (row): row is [string, string] => typeof row[1] === "string",
          ),
        )
      : source.read();
    let revision = 0;
    const listeners = new Set<Parameters<AdmittedAddressPort["subscribe"]>[0]>();
    let stop: (() => void) | undefined;
    return {
      ...source,
      current,
      read() {
        if (current()) captured = source.read();
        return new URLSearchParams(captured);
      },
      write(search, history, picker?: boolean) {
        if (!current()) return;
        revision++;
        source.write(search, history, picker);
      },
      subscribe(listener) {
        listeners.add(listener);
        stop ??= source.subscribe((traversed) => {
          if (current()) {
            revision++;
            captured = source.read();
            for (const notify of listeners) notify(traversed);
          }
        });
        return () => {
          listeners.delete(listener);
          if (listeners.size) return;
          stop?.();
          stop = undefined;
        };
      },
      revision: () => revision,
    } satisfies AdmittedAddressPort & { current(): boolean };
  }, [source, scope, admission, lifetime]);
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
  id: string | null;
  route: string;
  source: string;
  visible: boolean;
  Component: ComponentType;
  scope: RouteActivityScope;
  unmarkedEntry: object;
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
  id: string | null;
  visible: boolean;
  renderRoute: (body: ReactNode) => ReactNode;
}) {
  const root = useContext(KernelContext)?.root;
  const router = useRouter();
  const [lease] = useState(() =>
    root?.attach(
      entry.route,
      {
        entry: () => routerEntryToken(router.history.location.state).id,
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
              data-route-tab={id ?? "enrolling"}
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

/** Retain only visited leaf components. A retained Outlet would follow the active router. */
export function RetainedRoutes({
  route,
  active,
  tabs,
  ready,
  renderRoute,
}: {
  route: string | null;
  active: { id: string } | null;
  tabs: readonly ThreadTab[];
  ready: boolean;
  renderRoute: (body: ReactNode) => ReactNode;
}) {
  const router = useRouter();
  useSyncExternalStore(publicRoutes.subscribe, publicRoutes.revision, publicRoutes.revision);
  const location = useRouterState({ select: (state) => state.location });
  const tagged = historyOf(location.state).__peRouteTab;
  // Retention keys by this window's Place id. The selected conversation rides the visible entry's
  // search scope, so a chat switch or first-Send promotion never remounts a body.
  const selectedId = active?.id ?? (tagged?.route === route ? tagged.id : null);
  const retained = useRef<RetainedRoute[]>([]);
  for (const entry of retained.current) entry.visible = false;
  retained.current = retained.current.filter(
    (entry) =>
      (routeOf(entry.route) || publicRoutes.declaration(entry.route)) &&
      (entry.id
        ? !ready || entry.id === selectedId || tabs.some((tab) => tab.id === entry.id)
        : entry.route === route),
  );
  if (route) {
    const builtin = routeOf(route);
    const pathname =
      publicRoutes.declaration(route)?.address ??
      (builtin ? routeAddress(builtin).path : location.pathname);
    // N-03: retain codec text before resolving Page/target. Router-decoded JSON was dropped by
    // the Place's string-only address capture, retiring its document/Work when Activity hid it.
    const search = Object.freeze(Object.fromEntries(rawQuery(router)));
    const source = JSON.stringify(fixtureName(search));
    let entry = retained.current.find(
      (item) =>
        item.route === route &&
        (selectedId ? item.id === selectedId || item.id === null : item.id === null),
    );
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
        unmarkedEntry: router.history.location.state,
        scope: {
          pathname,
          search,
          current: () => {
            if (!next.visible) return false;
            const at = currentLocation(router);
            const tab = historyOf(at.state).__peRouteTab;
            // An untagged entry at this path belongs to the untabbed route by key: its own address
            // push mints a new state object, and identity went stale until this bank re-rendered,
            // dropping readings and moves (2026-11-03). A tab not yet tagged keeps
            // the identity check.
            return (
              at.pathname === pathname &&
              (tab
                ? tab.id === next.id
                : next.id === null || router.history.location.state === next.unmarkedEntry)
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
    entry.id = selectedId ?? entry.id;
    entry.visible = true;
    entry.unmarkedEntry = router.history.location.state;
    entry.scope.search = search;
  }
  return retained.current.map((entry) => (
    <RetainedPane
      key={entry.key}
      entry={entry}
      id={entry.id}
      visible={entry.visible}
      renderRoute={renderRoute}
    />
  ));
}
