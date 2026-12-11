import * as Atom from "effect/reactivity/Atom";
import { useMemo, useState, type ReactNode } from "react";
import type { z } from "zod";
import {
  bindWork,
  documentActTargetSchema,
  emptyListSearch,
  type DocumentKey,
  type JsonValue,
  type ListSearch,
  type ReadingState,
  type RouteStatePatch,
} from "@pe/host-contracts/agent";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { describeInputHistory } from "@pe/ducts-web/calc/input-history.neutral";
import { cellMembers, selectedKeys } from "@pe/ducts-web/cell-focus";
import type { WorkPatchError } from "@pe/ducts-web/context";
import { ductElements } from "@pe/ducts-web/identity";
import { AttentionScope, type Members, type SubjectKey } from "@pe/web-kernel/attention";
import { ElementIndexContext, elementIndex } from "@pe/web-kernel/element-index";
import { NativeObservationScope } from "@pe/web-kernel/revit/observation";
import { workCellAt } from "./cell-handle";
import type { HistorySnapshot } from "./history";
import { HistoryBoundary } from "./history-rail";
import type { HostReadResult } from "./host-read";
import { usePicturePose, useRouteSearchParams } from "./search-params";
import { useWorkTimeline } from "./use-timeline";
import { useWork, type WorkOutcome } from "./use-work";

export type HvacRouteNav = ReturnType<typeof useRouteSearchParams> & {
  readonly recorded?: HistorySnapshot;
};

export function parseListSearch(raw: string | null): ListSearch {
  if (!raw) return emptyListSearch();
  try {
    return JSON.parse(raw) as ListSearch;
  } catch {
    return { ...emptyListSearch(), keywords: raw };
  }
}

export const parseSort = (raw: string | null): "" | "name" => (raw === "name" ? "name" : "");

function patchQueryParams(setParams: HvacRouteNav["setParams"], patch: Record<string, unknown>) {
  const next: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === "") next[k] = null;
    else next[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  setParams(next, { replace: true });
}

export function HvacRouteBoundary({
  path,
  children,
}: {
  readonly path: string;
  readonly children: (nav: HvacRouteNav) => ReactNode;
}) {
  const nav = useRouteSearchParams(path);
  return (
    <HistoryBoundary address={nav.historyAddress}>
      {(snapshot) => children({ ...nav, recorded: snapshot })}
    </HistoryBoundary>
  );
}

export function useHvacRoute<TSchema extends z.ZodType<Record<string, unknown>>>({
  route,
  peerRoute,
  schema,
  restoreLabel,
  nav,
}: {
  readonly route: string;
  readonly peerRoute: string;
  readonly schema: TSchema;
  readonly restoreLabel: string;
  readonly nav: HvacRouteNav;
}) {
  const pose = usePicturePose(nav.params, nav.setParams);
  const [notice, setNotice] = useState<string | null>(null);
  const onWorkOutcome = (outcome: WorkOutcome) => setNotice(outcome.ok ? null : outcome.error);

  const work = useWork(nav.workBinding, { route, schema });
  const watchWorks = useMemo(
    () => [work.key, bindWork(peerRoute, nav.documentKey)],
    [work.key, peerRoute, nav.documentKey],
  );
  const readOnly = nav.recorded ? "Recorded snapshot is read-only" : null;
  const writeRefusal = readOnly ?? (nav.target ? null : "Open a Revit project document");

  const timeline = useWorkTimeline({
    works: [work.key],
    document: nav.documentKey,
    route,
    work,
    readOnly: Boolean(nav.recorded),
  });

  const select = (id: string) => pose.setSelected(id ? [id] : []);
  const onQuery = (patch: Record<string, unknown>) => patchQueryParams(nav.setParams, patch);

  const patchWork = async (
    patches: readonly RouteStatePatch[],
    history?: unknown,
  ): Promise<WorkPatchError> => {
    if (readOnly) return { code: "refused", message: readOnly };
    const described = history ? describeInputHistory(history as never) : undefined;
    const label =
      described?.label ??
      (history &&
      typeof history === "object" &&
      "label" in history &&
      typeof (history as { label?: unknown }).label === "string"
        ? (history as { label: string }).label
        : undefined);
    const outcome = await work.apply(patches, {
      ...(label ? { label } : {}),
      ...(history !== undefined ? { meta: history as JsonValue } : {}),
    });
    onWorkOutcome(outcome);
    if (!outcome.ok)
      return { code: outcome.stale ? "stale_revision" : "refused", message: outcome.error };
    return null;
  };

  const workState: ReadingState<z.output<TSchema>> = work.error
    ? { state: "refused", reason: work.error }
    : work.doc === undefined
      ? { state: "reading" }
      : readOnly
        ? { state: "refused", reason: readOnly }
        : { state: "ready", value: work.doc as never };

  const cellAt = (path: readonly [string, ...string[]]) =>
    workCellAt(work, path, { readOnly, onOutcome: onWorkOutcome });

  const onRestoreRecorded = async (snap: HistorySnapshot) => {
    const saved = snap.work.find((entry) => entry.handle.key.route === route);
    if (!saved) return;
    const parsed = schema.safeParse(saved.doc);
    if (!parsed.success) return;
    const patches: RouteStatePatch[] = Object.entries(parsed.data).map(([key, value]) => ({
      path: [key],
      value: value as JsonValue,
    }));
    const outcome = await work.restore(patches, { label: restoreLabel });
    if (!outcome.ok) setNotice(outcome.error);
  };

  const statusOf = (
    primary: Pick<HostReadResult<unknown>, "error" | "loading" | "value">,
    loadingLabel: string,
  ) => ({
    says:
      notice ??
      work.error ??
      primary.error ??
      (primary.loading && !primary.value ? loadingLabel : null),
    blocked: Boolean(notice || work.error || primary.error),
    detail: notice ?? work.error ?? primary.error ?? null,
    readiness: (work.error || primary.error
      ? "blocked"
      : work.loading || primary.loading
        ? "pending"
        : "ready") as "blocked" | "pending" | "ready",
  });

  return {
    pose,
    notice,
    setNotice,
    onWorkOutcome,
    work,
    watchWorks,
    readOnly,
    writeRefusal,
    timeline,
    select,
    onQuery,
    patchWork,
    workState,
    cellAt,
    onRestoreRecorded,
    statusOf,
  };
}

export interface DuctAttention {
  readonly selected: readonly SubjectKey[];
  readonly members: Members;
  readonly references: readonly { readonly elementId: number; readonly uniqueId?: string | null }[];
}

export function useDuctAttention(
  snapshot: DuctSnapshot | { readonly kind: "absent" } | undefined,
  selectedIds: readonly string[],
): DuctAttention {
  const validSnapshot = snapshot && !("kind" in snapshot) ? snapshot : undefined;
  const elements = useMemo(() => ductElements(validSnapshot), [validSnapshot]);
  const selected = useMemo(() => selectedKeys(selectedIds), [selectedIds]);
  const members = useMemo(() => cellMembers(selected, elements), [selected, elements]);
  const references = useMemo(
    () =>
      validSnapshot
        ? [...validSnapshot.nodes, ...validSnapshot.segments].map(({ id, uniqueId }) => ({
            elementId: id,
            uniqueId,
          }))
        : [],
    [validSnapshot],
  );
  return { selected, members, references };
}

/**
 * Provides `ElementIndexContext`, `AttentionScope` and `NativeObservationScope` for HVAC product
 * panes (`duct-systems`, `fans`) so 3D hover/selection and Revit element context menus stay wired.
 */
export function HvacPaneScope({
  route,
  documentKey,
  value,
  attention,
  children,
}: {
  readonly route: string;
  readonly documentKey: DocumentKey | null;
  readonly value: ReadingState<unknown>;
  readonly attention: DuctAttention;
  readonly children: ReactNode;
}) {
  const doc = documentKey ?? `${route}:unbound`;
  const { selected, members, references } = attention;
  const selectedAtom = useMemo(
    () => Atom.make<ReadonlySet<SubjectKey>>(() => new Set(selected)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selected.join(",")],
  );
  const pairs = references.map((r) => `${r.elementId}=${r.uniqueId ?? ""}`).join();
  const elements = useMemo(
    () => elementIndex(references),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pairs],
  );
  const act = documentActTargetSchema.safeParse({ key: documentKey ?? undefined }).data;
  const stale = value.state === "refreshing" || value.state === "stale";
  const observation = {
    scope: stale
      ? null
      : { document: documentKey, source: "native" as const, ...(act ? { act } : {}) },
    references,
  };
  return (
    <ElementIndexContext value={elements}>
      <AttentionScope doc={doc} selected={selectedAtom} members={members}>
        <NativeObservationScope value={observation}>
          {/* The body draws once its first read answers, so arriving data moves nothing. */}
          {value.state === "reading" ? null : children}
        </NativeObservationScope>
      </AttentionScope>
    </ElementIndexContext>
  );
}
