import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import {
  placeLink,
  placePolicy,
  placeSearch,
  placesReadingSchema,
  resolveInventoryDocument,
  routeAddress,
  routeOf,
  type Carry,
  type DocumentKey,
  type NavigationReceipt,
  type Place,
  type RouteKey,
  type ShellBasis,
  type TargetResolution,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { subjectState } from "@pe/web-kernel/shell/subject";
import { peClient } from "#/host/pe-client";
import { useShellCut } from "#/navigation/notice-feed";
import { parseTarget } from "#/route/target-codec";
import {
  addressHref,
  captureVisit,
  commitAddress,
  historyOf,
  rawQuery,
  type Visit,
} from "#/route/url";
import { registeredPlace } from "#/shell/places";
import {
  inventoryOf,
  previousOf,
  retainTargetInventory,
  targetInventory,
  useInventory,
} from "#/host/environment-state";

export type Landing =
  | { kind: "landed"; href: string; places?: ShellBasis }
  | {
      kind: "stayed";
      reason: "refused" | "superseded" | "unchanged" | "failed" | "closed";
      message?: string;
    };

export interface ClosedWorkNotice {
  readonly documentId: string;
  readonly document: string | null;
  readonly intent: string;
  readonly unfinished: number;
  readonly reason: string | null;
}

type Source = NavigationReceipt["source"];

const manifestByPath = new Map<string, (typeof routeManifest)[number]>(
  routeManifest.map((entry) => [entry.path, entry]),
);
const manifestByKey = new Map<string, (typeof routeManifest)[number]>(
  routeManifest.map((entry) => [entry.key, entry]),
);

function placePath(route: string): string | null {
  const builtin = routeOf(route);
  return builtin ? routeAddress(builtin).path : (manifestByKey.get(route)?.path ?? null);
}

/** A sendable link to Place `row`: its route and stored fields only. */
export function linkOf(row: Place): string | null {
  const path = placePath(row.route);
  return path ? placeLink(path, row, registeredPlace(row.route)) : null;
}

function withThreadCarry(query: URLSearchParams, current: URLSearchParams) {
  const thread = current.get("thread");
  if (thread && !query.has("thread")) query.set("thread", thread);
  return query;
}

export interface ShellNavigationValue {
  readonly route: RouteKey | null;
  readonly tabs: readonly Place[];
  readonly active: { readonly id: string } | null;
  readonly canDuplicate: boolean;
  readonly target: DocumentKey | null;
  readonly currentWork: string | null;
  readonly failure: string | null;
  readonly peaOpens: number;
  readonly closedWork: ClosedWorkNotice | null;
  readonly document: {
    readonly key: DocumentKey | null;
    readonly title: string | null;
    readonly bound: boolean;
    readonly closed: boolean;
    readonly busy: boolean;
  };
  readonly open: (
    visit: Visit,
    route: string,
    page?: Record<string, unknown>,
    carry?: Partial<Carry>,
    source?: Source,
  ) => Promise<Landing>;
  readonly select: (visit: Visit, tab: Place) => Promise<Landing>;
  readonly close: (tab: Place) => Promise<Landing>;
  readonly retarget: (visit: Visit, tab: Place | null, key: string | null) => Promise<void>;
  readonly patch: (fields: Record<string, unknown>) => Promise<Landing>;
  readonly write: (visit: Visit, query: URLSearchParams) => void;
  readonly duplicate: (visit: Visit) => Promise<void>;
  readonly showPlace: (
    visit: Visit,
    id: string,
    revision: ShellBasis,
    stillCurrent?: () => boolean,
  ) => Promise<void>;
  readonly work: (
    visit: Visit,
    thread: string,
    route: string,
    resumed?: {
      readonly url?: string | null;
      readonly document?: string | null;
      readonly reason?: string | null;
    },
    closed?: Omit<ClosedWorkNotice, "reason">,
  ) => Promise<void>;
  readonly workLink: () => string | undefined;
}

const ShellNavigationContext = createContext<ShellNavigationValue | null>(null);

export const useShellNavigation = () => useContext(ShellNavigationContext);

export function ShellNavigationProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const location = useRouterState({
    select: (state) => ({
      pathname: state.location.pathname,
      searchStr: state.location.searchStr,
    }),
  });
  const cut = useShellCut();
  const inventoryReading = useInventory();
  const [failure, setFailure] = useState<string | null>(null);
  const [peaOpens, setPeaOpens] = useState(0);
  const [closedWork, setClosedWork] = useState<ClosedWorkNotice | null>(null);

  const manifestEntry = manifestByPath.get(location.pathname);
  const route = manifestEntry ? (routeOf(manifestEntry.key) ?? null) : null;
  const searchParams = useMemo(() => new URLSearchParams(location.searchStr), [location.searchStr]);
  const target = parseTarget(searchParams.get("target"));
  const currentWork = searchParams.get("work") || null;
  const placeParam = searchParams.get("place") || null;

  const placesFrame = cut?.Places;
  const parsedPlaces = useMemo(() => {
    if (placesFrame?.outcome.kind !== "success") return null;
    const parsed = placesReadingSchema.safeParse(placesFrame.outcome.value);
    return parsed.success ? { ...parsed.data, basis: placesFrame.basis } : null;
  }, [placesFrame]);
  const tabs: readonly Place[] = parsedPlaces?.places ?? [];
  const shownRow =
    (placeParam ? tabs.find((tab) => tab.id === placeParam) : null) ??
    (route ? tabs.find((tab) => tab.route === route) : null) ??
    null;

  // Target resolution against live Revit inventory
  const lastInventory = useRef<ReturnType<typeof targetInventory>>({ kind: "checking" });
  const inventoryView = retainTargetInventory(
    targetInventory(inventoryReading),
    lastInventory.current,
  );
  lastInventory.current = inventoryView;
  const resolution: TargetResolution = target
    ? resolveInventoryDocument(target, inventoryView)
    : { kind: "choose", reason: "missing" };
  const docs = inventoryOf(previousOf(inventoryReading)?.sessions ?? []).flatMap(
    (session) => session.openDocuments ?? [],
  );
  const titleByKey = useRef(new Map<string, string>());
  for (const doc of docs) if (doc.key) titleByKey.current.set(doc.key, doc.title);
  const resolvedDoc =
    resolution.kind === "resolved" && resolution.target.kind === "document"
      ? resolution.target
      : null;
  const documentKey = target ?? resolvedDoc?.key ?? null;
  const documentTitle = documentKey ? (titleByKey.current.get(documentKey) ?? null) : null;
  const bindingLost =
    !!target && resolution.kind === "choose" && resolution.reason === "document-closed";
  const documentBusy = !!target && inventoryReading.state !== "ready";

  const open = useCallback<ShellNavigationValue["open"]>(
    async (visit, nextRoute, page, carry, source) => {
      if (!visit.current()) return { kind: "stayed", reason: "superseded" };
      const key = routeOf(nextRoute);
      const path = placePath(nextRoute);
      if (!path)
        return { kind: "stayed", reason: "refused", message: `Unknown route: ${nextRoute}` };
      const query = new URLSearchParams();
      if (key && page) {
        const encoded = routeAddress(key).write(page as never);
        for (const [k, v] of Object.entries(encoded)) if (v != null) query.set(k, v);
      }
      if (carry?.target) query.set("target", carry.target);
      if (carry?.work) query.set("work", carry.work);
      if (carry?.thread) query.set("thread", carry.thread);
      withThreadCarry(query, rawQuery(router));
      const href = addressHref(path, query);
      setFailure(null);
      setClosedWork(null);
      if (source === "pea") setPeaOpens((n) => n + 1);
      await commitAddress(visit, router, path, query);
      return { kind: "landed", href };
    },
    [router],
  );

  const select = useCallback<ShellNavigationValue["select"]>(
    async (visit, tab) => {
      if (!visit.current()) return { kind: "stayed", reason: "superseded" };
      const path = placePath(tab.route);
      if (!path) return { kind: "stayed", reason: "refused" };
      const query = withThreadCarry(placeSearch(tab, registeredPlace(tab.route)), rawQuery(router));
      query.set("place", tab.id);
      const href = addressHref(path, query);
      setFailure(null);
      await commitAddress(visit, router, path, query);
      return { kind: "landed", href };
    },
    [router],
  );

  const close = useCallback<ShellNavigationValue["close"]>(
    async (tab) => {
      const basis = parsedPlaces?.basis;
      if (!basis) return { kind: "stayed", reason: "unchanged" };
      try {
        await peClient.call("places.put", {
          body: { kind: "close-place", id: tab.id, reads: {} },
        });
        return { kind: "landed", href: historyOf(router).location.href };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setFailure(message);
        return { kind: "stayed", reason: "failed", message };
      }
    },
    [parsedPlaces?.basis, router],
  );

  const retarget = useCallback<ShellNavigationValue["retarget"]>(
    async (visit, _tab, key) => {
      if (!visit.current()) return;
      const next = rawQuery(router);
      if (key) next.set("target", key);
      else next.delete("target");
      await commitAddress(visit, router, historyOf(router).location.pathname, next, {
        replace: true,
      });
    },
    [router],
  );

  const patch = useCallback<ShellNavigationValue["patch"]>(
    async (fields) => {
      if (!route) return { kind: "stayed", reason: "unchanged" };
      const next = rawQuery(router);
      const encoded = routeAddress(route).write(fields as never);
      for (const [k, v] of Object.entries(encoded)) {
        if (v === undefined || v === null) next.delete(k);
        else next.set(k, v);
      }
      const pathname = historyOf(router).location.pathname;
      const href = addressHref(pathname, next);
      await commitAddress(captureVisit(historyOf(router)), router, pathname, next, {
        replace: true,
      });
      return { kind: "landed", href };
    },
    [route, router],
  );

  const write = useCallback<ShellNavigationValue["write"]>(
    (visit, query) => {
      void commitAddress(visit, router, historyOf(router).location.pathname, query, {
        replace: true,
      });
    },
    [router],
  );

  const duplicate = useCallback<ShellNavigationValue["duplicate"]>(
    async (visit) => {
      if (!route) return;
      await open(visit, route, undefined, target ? { target } : {});
    },
    [open, route, target],
  );

  const showPlace = useCallback<ShellNavigationValue["showPlace"]>(
    async (visit, id, _revision, stillCurrent) => {
      if (stillCurrent && !stillCurrent()) return;
      const match = tabs.find((tab) => tab.id === id);
      if (match) await select(visit, match);
    },
    [tabs, select],
  );

  const work = useCallback<ShellNavigationValue["work"]>(
    async (visit, thread, nextRoute, resumed, closed) => {
      if (!visit.current()) return;
      setClosedWork(closed ? { ...closed, reason: resumed?.reason ?? null } : null);
      if (resumed?.url) {
        const parsed = new URL(resumed.url, "http://app.invalid");
        const query = new URLSearchParams(parsed.search);
        query.set("thread", thread);
        if (resumed.document) query.set("target", resumed.document);
        await commitAddress(visit, router, parsed.pathname, query);
        return;
      }
      await open(visit, nextRoute, undefined, {
        thread,
        ...(resumed?.document ? { target: resumed.document } : {}),
      });
    },
    [router, open],
  );

  const workLink = useCallback(() => {
    if (shownRow) {
      return (
        subjectState(
          shownRow.route,
          Object.fromEntries(placeSearch(shownRow, registeredPlace(shownRow.route))),
        ).link ??
        linkOf(shownRow) ??
        undefined
      );
    }
    if (!route) return undefined;
    const path = placePath(route);
    if (!path) return undefined;
    const query = rawQuery(router);
    return subjectState(route, Object.fromEntries(query)).link ?? addressHref(path, query);
  }, [shownRow, route, router]);

  const value = useMemo<ShellNavigationValue>(
    () => ({
      route,
      tabs,
      active: shownRow ? { id: shownRow.id } : null,
      canDuplicate: !!route && placePolicy(route) !== "singleton",
      target,
      currentWork,
      failure,
      peaOpens,
      closedWork,
      document: {
        key: documentKey,
        title: documentTitle,
        bound: resolvedDoc !== null,
        closed: bindingLost,
        busy: documentBusy,
      },
      open,
      select,
      close,
      retarget,
      patch,
      write,
      duplicate,
      showPlace,
      work,
      workLink,
    }),
    [
      route,
      tabs,
      shownRow,
      target,
      currentWork,
      failure,
      peaOpens,
      closedWork,
      documentKey,
      documentTitle,
      resolvedDoc,
      bindingLost,
      documentBusy,
      open,
      select,
      close,
      retarget,
      patch,
      write,
      duplicate,
      showPlace,
      work,
      workLink,
    ],
  );

  return (
    <ShellNavigationContext.Provider value={value}>{children}</ShellNavigationContext.Provider>
  );
}
