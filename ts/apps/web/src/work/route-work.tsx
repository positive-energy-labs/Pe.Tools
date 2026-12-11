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
import { AttentionScope, type Members, type SubjectKey } from "@pe/web-kernel/attention";
import { ElementIndexContext, elementIndex } from "@pe/web-kernel/element-index";
import { NativeObservationScope } from "@pe/web-kernel/revit/observation";
import { workCellAt } from "./cell-handle";
import type { HistorySnapshot } from "./history";
import { HistoryBoundary } from "./history-rail";
import type { ReadResult } from "./use-read";
import { usePicturePose, useRouteSearchParams } from "./search-params";
import { useWorkTimeline } from "./use-timeline";
import { useWork, type WorkOutcome } from "./use-work";

export type RouteWorkNav = ReturnType<typeof useRouteSearchParams> & {
  readonly recorded?: HistorySnapshot;
};

type WorkPatchError = { readonly code?: string; readonly message: string } | null;

interface PaneAttention {
  readonly selected: readonly SubjectKey[];
  readonly members: Members;
  readonly references: readonly { readonly elementId: number; readonly uniqueId?: string | null }[];
}

export function parseListSearch(raw: string | null): ListSearch {
  if (!raw) return emptyListSearch();
  try {
    return JSON.parse(raw) as ListSearch;
  } catch {
    return { ...emptyListSearch(), keywords: raw };
  }
}

export const parseSort = (raw: string | null): "" | "name" => (raw === "name" ? "name" : "");

function patchQueryParams(setParams: RouteWorkNav["setParams"], patch: Record<string, unknown>) {
  const next: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === "") next[k] = null;
    else next[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  setParams(next, { replace: true });
}

export function RouteWorkBoundary({
  path,
  children,
}: {
  readonly path: string;
  readonly children: (nav: RouteWorkNav) => ReactNode;
}) {
  const nav = useRouteSearchParams(path);
  return (
    <HistoryBoundary address={nav.historyAddress}>
      {(snapshot) => children({ ...nav, recorded: snapshot })}
    </HistoryBoundary>
  );
}

export function useRouteWork<TSchema extends z.ZodType<Record<string, unknown>>>({
  route,
  peerRoute,
  schema,
  restoreLabel,
  nav,
  describeEdit,
}: {
  readonly route: string;
  readonly peerRoute?: string;
  readonly schema: TSchema;
  readonly restoreLabel: string;
  readonly nav: RouteWorkNav;
  readonly describeEdit?: (history: unknown) => { readonly label?: string } | undefined;
}) {
  const pose = usePicturePose(nav.params, nav.setParams);
  const [notice, setNotice] = useState<string | null>(null);
  const onWorkOutcome = (outcome: WorkOutcome) => setNotice(outcome.ok ? null : outcome.error);

  const work = useWork(nav.workBinding, { route, schema });
  const watchWorks = useMemo(
    () =>
      work.key?.binding === "document"
        ? [work.key, ...(peerRoute ? [bindWork(peerRoute, work.key.target)] : [])]
        : [],
    [work.key, peerRoute, nav.documentKey],
  );
  const readOnly = nav.recorded ? "Recorded snapshot is read-only" : null;
  const writeRefusal = readOnly ?? (nav.target ? null : "Open a Revit project document");

  const timeline = useWorkTimeline({
    works: watchWorks,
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
    const described = history !== undefined ? describeEdit?.(history) : undefined;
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
    primary: Pick<ReadResult<unknown>, "error" | "status" | "data">,
    loadingLabel: string,
  ) => ({
    says:
      notice ??
      work.error ??
      primary.error ??
      (primary.status === "loading" && !primary.data ? loadingLabel : null),
    blocked: Boolean(notice || work.error || primary.error),
    detail: notice ?? work.error ?? primary.error ?? null,
    readiness: (work.error || primary.error
      ? "blocked"
      : work.loading || primary.status === "loading"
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

/**
 * Provides `ElementIndexContext`, `AttentionScope` and `NativeObservationScope` for route
 * panes so 3D hover/selection and Revit element context menus stay wired.
 */
export function PaneScope({
  route,
  documentKey,
  value,
  attention,
  children,
}: {
  readonly route: string;
  readonly documentKey: DocumentKey | null;
  readonly value: ReadingState<unknown>;
  readonly attention: PaneAttention;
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
