import { useCallback, useMemo } from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import {
  documentKeySchema,
  parseWorkKey,
  type DocumentKey,
  type ExecutionTarget,
  type PicturePage,
} from "@pe/host-contracts/agent";
import { useRouteActivity } from "@pe/web-kernel/shell/activity";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { commitAddress, historyOf, rawQuery, useAddressVisit } from "#/route/url";
import { parseTarget } from "#/route/target-codec";
import type { HistoryAddressPort } from "./history-rail";
import type { WorkBinding } from "./use-work";

/**
 * Read and update URL search params for a plain TanStack route through the app's visit-aware
 * `commitAddress` adapter (satisfying `address-writes.guard.test.ts` and preserving camera pose,
 * selection, and filters in deep links!).
 */
export function useRouteSearchParams(pathname: string) {
  const router = useRouter();
  const visitAtPress = useAddressVisit();
  const activity = useRouteActivity();
  const location = useRouterState({
    select: (state) => ({
      pathname: state.location.pathname,
      searchStr: state.location.searchStr,
      search: state.location.search as Record<string, unknown>,
    }),
  });

  const params = useMemo(() => {
    if (activity && !activity.current()) {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(activity.search)) if (typeof v === "string") p.set(k, v);
      return p;
    }
    return new URLSearchParams(location.searchStr);
  }, [activity, location.searchStr]);

  const setParams = useCallback(
    (
      patch: Readonly<Record<string, string | null | undefined>>,
      options: { readonly replace?: boolean } = {},
    ) => {
      const next = rawQuery(router);
      for (const [key, value] of Object.entries(patch)) {
        if (value == null || value === "") next.delete(key);
        else next.set(key, value);
      }
      const visit = visitAtPress();
      void commitAddress(visit, router, pathname, next, { replace: options.replace });
    },
    [router, visitAtPress, pathname],
  );

  const historyAddress = useMemo<HistoryAddressPort>(
    () => ({
      read: () => rawQuery(router),
      view: (search, visit) => {
        void commitAddress(visit, router, pathname, search, { replace: true });
      },
      subscribe: (listener) => historyOf(router).subscribe(listener),
    }),
    [router, pathname],
  );

  const targetRaw = params.get("target");
  const documentKey: DocumentKey | null = useMemo(() => {
    const parsed = parseTarget(targetRaw);
    if (parsed) return parsed;
    const direct = documentKeySchema.safeParse(targetRaw);
    return direct.success ? direct.data : null;
  }, [targetRaw]);
  const workParam = params.get("work") ?? undefined;
  const fixture = fixtureName(Object.fromEntries(params));
  const at = params.get("at");
  const compare = params.get("compare") === "now";

  const target: ExecutionTarget | null = useMemo(
    () => (documentKey ? { kind: "document", key: documentKey } : null),
    [documentKey],
  );

  const workBinding: WorkBinding = useMemo(() => {
    // `?work=` names a file's Work by its key; any other Work is its document's. A file's Work
    // binds only on its own route: a Settings file link never binds under /families.
    const named = workParam === undefined ? null : parseWorkKey(workParam);
    if (named?.binding === "file")
      return named.route === pathname.slice(1) ? { file: named.file } : null;
    if (documentKey) return { target: documentKey };
    return null;
  }, [documentKey, workParam, pathname]);

  return {
    params,
    search: Object.fromEntries(params),
    setParams,
    historyAddress,
    documentKey,
    target,
    workBinding,
    workParam,
    fixture,
    at,
    compare,
  };
}

/** Decode and persist 3D / plan camera pose (`PicturePage`) cleanly in TanStack search params. */
export function usePicturePose(
  params: URLSearchParams,
  setParams: (
    patch: Readonly<Record<string, string | null | undefined>>,
    options?: { readonly replace?: boolean },
  ) => void,
): {
  readonly page: PicturePage;
  readonly setPage: (patch: Partial<PicturePage>) => void;
  readonly selectedIds: readonly string[];
  readonly setSelected: (ids: readonly string[]) => void;
} {
  const json = <T>(key: string, fallback: T): T => {
    const raw = params.get(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  const selectedStr = params.get("selected") ?? "";
  const selectedIds = useMemo(
    () => (selectedStr ? selectedStr.split(",").filter(Boolean) : []),
    [selectedStr],
  );
  const page: PicturePage = useMemo(() => {
    const layersRaw = params.get("layers");
    let layers: PicturePage["layers"] = "default";
    if (layersRaw && layersRaw !== "default") {
      try {
        const parsed = JSON.parse(layersRaw);
        if (Array.isArray(parsed))
          layers = parsed.filter((x): x is string => typeof x === "string");
      } catch {
        layers = layersRaw.split(",").filter(Boolean);
      }
    }
    const radiusRaw = Number(params.get("contextRadiusFt"));
    return {
      contextRadiusFt: Number.isFinite(radiusRaw) && radiusRaw > 0 ? radiusRaw : 10,
      sceneView: json<PicturePage["sceneView"]>("sceneView", { preset: "all", section: null }),
      viewport: json<PicturePage["viewport"]>("viewport", null),
      context: (params.get("context") as PicturePage["context"]) || "glass",
      layers,
      encoding: params.get("encoding") ?? "",
      picture: params.get("picture") || "model",
      selected: selectedStr,
      issue: selectedStr.startsWith("issue:") ? selectedStr.slice(6) : "",
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.toString()]);

  const setSelected = useCallback(
    (ids: readonly string[]) => {
      setParams({ selected: ids.length ? ids.join(",") : null }, { replace: true });
    },
    [setParams],
  );

  const setPage = useCallback(
    (patch: Partial<PicturePage>) => {
      const next: Record<string, string | null | undefined> = {};
      if ("contextRadiusFt" in patch)
        next.contextRadiusFt =
          patch.contextRadiusFt != null && patch.contextRadiusFt !== 10
            ? String(patch.contextRadiusFt)
            : null;
      if ("sceneView" in patch)
        next.sceneView = patch.sceneView ? JSON.stringify(patch.sceneView) : null;
      if ("viewport" in patch)
        next.viewport = patch.viewport ? JSON.stringify(patch.viewport) : null;
      if ("layers" in patch)
        next.layers =
          patch.layers === "default" || patch.layers == null ? null : JSON.stringify(patch.layers);
      if ("context" in patch)
        next.context = patch.context && patch.context !== "glass" ? patch.context : null;
      if ("encoding" in patch) next.encoding = patch.encoding || null;
      if ("picture" in patch)
        next.picture = patch.picture && patch.picture !== "model" ? patch.picture : null;
      if ("selected" in patch) next.selected = patch.selected || null;
      else if ("issue" in patch) next.selected = patch.issue ? `issue:${patch.issue}` : null;
      setParams(next, { replace: true });
    },
    [setParams],
  );

  return { page, setPage, selectedIds, setSelected };
}
