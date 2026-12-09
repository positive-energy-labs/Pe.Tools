import { lazy, Suspense, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  bindWork,
  cellPatches,
  emptyListSearch,
  type JsonValue,
  type RouteStatePatch,
} from "@pe/agent-contracts";
import { handle } from "@pe/agent-contracts/handle";
import { fanWriteScopeMessage, fansDocumentSchema } from "@pe/fans-contract/fans";
import { FAN_DETAIL_LIMIT } from "@pe/fans-contract/fans-read";
import { fanEditPatches, product, type FansCalcEdits } from "@pe/fans-contract/product";
import { stableFanKey } from "@pe/ducts-web/calc/model";
import { describeInputHistory } from "@pe/ducts-web/calc/input-history.neutral";
import { cellMembers, selectedKeys } from "@pe/ducts-web/cell-focus";
import { ductElements } from "@pe/ducts-web/identity";
import { presentLosses } from "@pe/ducts-web/reviews";
import { fansCalc } from "@pe/fans-web/calc";
import { LedgerBody, RosterBody } from "@pe/fans-web/mount";
import {
  calc as calcRead,
  roster as rosterReadOf,
  type FansDrawContext,
} from "@pe/fans-web/context";
import { Pane, PaneFloorBoundary, PaneLoading, PaneSplit } from "@pe/kit/lang/pane";
import type { TeachingLayout } from "@pe/kit/lang/teach";
import { ReviewedCommandButton, useReviewedCommand } from "#/work/command-button";
import { HistoryBoundary, RecordedPoints } from "#/work/history-rail";
import { useHostRead } from "#/work/host-read";
import { ModelPictureView } from "#/work/picture";
import { ProductPaneScope, buildProductDrawContext } from "#/work/product-context";
import { usePicturePose, useRouteSearchParams } from "#/work/search-params";
import { Sheet } from "#/work/sheet";
import { useSubjectParam } from "#/work/subject-param";
import { useWorkTimeline } from "#/work/use-timeline";
import { useWork } from "#/work/use-work";
import { WorkRoute } from "#/work/work-route";

const FanPicture = lazy(() =>
  import("@pe/fans-web/picture").then((module) => ({ default: module.FanPicture })),
);

const declared = product.routes.fans;
type FansCalcData = NonNullable<z.output<typeof calcRead.output>["value"]>["data"];
type FansWorkDoc = z.infer<typeof fansDocumentSchema>;

const FANS_TEACHING: TeachingLayout = {
  id: "fans-root",
  axis: "horizontal",
  target: "start",
  size: 420,
  minSize: 280,
  start: {
    id: "fans-left",
    axis: "vertical",
    target: "end",
    size: 360,
    start: { id: "calc-roster", label: "Fans", purpose: "Open fan ports" },
    end: { id: "calc-inputs", label: "Inputs", purpose: "Edit fan inputs" },
  },
  end: {
    id: "fans-right",
    axis: "vertical",
    target: "start",
    size: 360,
    start: { id: "calc-picture", label: "Picture", purpose: "Inspect fan paths" },
    end: { id: "calc-ledger", label: "Ledger", purpose: "Inspect ESP and provenance" },
  },
};

function parseListSearch(raw: string | null) {
  if (!raw) return emptyListSearch();
  try {
    return JSON.parse(raw);
  } catch {
    return { ...emptyListSearch(), keywords: raw };
  }
}

export const Route = createFileRoute("/fans")({
  component: FansRoute,
});

export function FansRoute() {
  const nav = useRouteSearchParams("/fans");
  return (
    <HistoryBoundary address={nav.historyAddress}>
      {(snapshot) => <FansScreen {...nav} recorded={snapshot} />}
    </HistoryBoundary>
  );
}

function FansScreen({
  params,
  search,
  setParams,
  historyAddress,
  documentKey,
  target,
  workBinding,
  fixture,
  compare,
  recorded,
}: ReturnType<typeof useRouteSearchParams> & {
  recorded?: import("#/work/history").HistorySnapshot;
}) {
  const fanSubject = useSubjectParam("fan", params, setParams, { max: FAN_DETAIL_LIMIT });
  const pose = usePicturePose(params, setParams);
  const [notice, setNotice] = useState<string | null>(null);

  const work = useWork(workBinding, { route: "fans", schema: fansDocumentSchema });
  const watchWorks = useMemo(
    () => [work.key, bindWork("duct-systems", documentKey)],
    [work.key, documentKey],
  );
  const readOnly = recorded ? "Recorded snapshot is read-only" : null;

  // The reads take the contract's `fan` ("all" or port codes), not the URL's open-set shape.
  const rosterArgs = useMemo(() => ({ fan: "all" }), []);
  const calcArgs = useMemo(
    () => ({ fan: fanSubject.value.kind === "all" ? "all" : fanSubject.value.ids }),
    [fanSubject.value],
  );

  const rosterRead = useHostRead<FansCalcData>(
    rosterReadOf,
    target || fixture ? rosterArgs : null,
    { target, fixture, watchWorks },
  );
  const calc = useHostRead<FansCalcData>(calcRead, target || fixture ? calcArgs : null, {
    target,
    fixture,
    watchWorks,
  });

  const timeline = useWorkTimeline({
    works: [work.key],
    document: documentKey,
    route: "fans",
    work,
    readOnly: Boolean(recorded),
  });

  const lossesVerb = useReviewedCommand({
    command: handle("sheet.apply"),
    label: "Write to Revit",
    target,
    refusal: readOnly ?? (target ? null : "Open a Revit project document"),
    prepare: async () => {
      if (work.doc?.writeIntent.edit?.value?.walk) return {};
      const rows = calc.value?.rows ?? rosterRead.value?.rows ?? [];
      const fan = fanSubject.value;
      const port =
        fan.kind === "all"
          ? rows.length === 1
            ? rows[0]
            : undefined
          : fan.ids.length === 1
            ? rows.find((row) => stableFanKey(row) === fan.ids[0])
            : undefined;
      if (!port) throw Error(fanWriteScopeMessage);
      const patches = cellPatches([], "writeIntent", (work.doc?.writeIntent ?? {}) as never, {
        kind: "set",
        rung: { value: { walk: { unitId: port.unitId, portIndex: port.portIndex } } },
      });
      const outcome = await work.apply(patches, { label: "Write scope" });
      if (!outcome.ok) {
        setNotice(outcome.error);
        throw Error(outcome.error);
      }
      return {};
    },
    present: (result) =>
      presentLosses(result as never, {
        page: { stage: "calc" },
        readings: {
          calcSnapshot: { value: calc.value?.calcSnapshot as never },
          fansWork: { value: work.doc as never },
        },
      }),
    onDone: () => {
      calc.refresh();
      rosterRead.refresh();
    },
  });

  const rosterSearch = useMemo(() => parseListSearch(params.get("rosterSearch")), [params]);
  const rosterSort = params.get("rosterSort") === "name" ? "name" : "";
  const selectedItems = useMemo(
    () => pose.selectedIds.map((id) => ({ kind: "focus" as const, id })),
    [pose.selectedIds],
  );
  const pageState = useMemo(
    () => ({
      ...pose.page,
      fan: fanSubject.value,
      rosterSearch,
      rosterSort,
      selected: selectedItems,
    }),
    [pose.page, fanSubject.value, rosterSearch, rosterSort, selectedItems],
  );

  const readsMap = useMemo(
    () =>
      new Map<string, typeof calc.reading>([
        [calcRead.key, calc.reading],
        [rosterReadOf.key, rosterRead.reading],
      ]),
    [calc.reading, rosterRead.reading],
  );

  const drawCtx = useMemo(
    () =>
      buildProductDrawContext<typeof pageState, FansCalcData, FansWorkDoc, FansCalcEdits>({
        route: "fans",
        page: pageState,
        setPose: (patch) => pose.setPage(patch),
        setQuery: (patch) => {
          const next: Record<string, string | null> = {};
          if ("rosterSearch" in patch)
            next.rosterSearch = patch.rosterSearch ? JSON.stringify(patch.rosterSearch) : null;
          if ("rosterSort" in patch)
            next.rosterSort = patch.rosterSort ? String(patch.rosterSort) : null;
          setParams(next, { replace: true });
        },
        setSelected: (items) => pose.setSelected(items.map((item) => item.id)),
        target,
        value: calc.reading,
        reads: readsMap,
        work,
        editPatches: fanEditPatches,
        describeEdit: describeInputHistory as never,
        verbs: { losses: lossesVerb },
        readOnly,
        onWorkOutcome: (outcome) => setNotice(outcome.ok ? null : outcome.error),
        refresh: () => {
          calc.refresh();
          rosterRead.refresh();
        },
      }) as unknown as FansDrawContext,
    [pageState, pose, setParams, target, calc, rosterRead, readsMap, work, lossesVerb, readOnly],
  );

  const rosterCtx = useMemo(
    () => ({ ...drawCtx, value: rosterRead.reading }) as unknown as FansDrawContext,
    [drawCtx, rosterRead.reading],
  );

  const snapshot = calc.value?.calcSnapshot;
  const elements = useMemo(
    () => ductElements(snapshot && !("kind" in snapshot) ? snapshot : undefined),
    [snapshot],
  );
  const focusSelected = useMemo(() => selectedKeys(pose.selectedIds), [pose.selectedIds]);
  const members = useMemo(() => cellMembers(focusSelected, elements), [focusSelected, elements]);
  const references = useMemo(
    () =>
      !snapshot || "kind" in snapshot
        ? []
        : [...snapshot.nodes, ...snapshot.segments].map(({ id, uniqueId }) => ({
            elementId: id,
            uniqueId,
          })),
    [snapshot],
  );

  const onRestoreRecorded = async (snap: import("#/work/history").HistorySnapshot) => {
    const saved = snap.work.find((entry) => entry.handle.key.route === "fans");
    if (!saved) return;
    const parsed = fansDocumentSchema.safeParse(saved.doc);
    if (!parsed.success) return;
    const patches: RouteStatePatch[] = Object.entries(parsed.data).map(([key, value]) => ({
      path: [key],
      value: value as JsonValue,
    }));
    const outcome = await work.restore(patches, { label: "Restore recorded Fans Work" });
    if (!outcome.ok) setNotice(outcome.error);
  };

  return (
    <WorkRoute
      route="fans"
      teaching={FANS_TEACHING}
      documentKey={documentKey}
      revision={work.revision}
      status={{
        says:
          notice ??
          work.error ??
          calc.error ??
          (calc.loading && !calc.value ? "Loading Fans…" : null),
        blocked: Boolean(notice || work.error || calc.error),
        detail: notice ?? work.error ?? calc.error ?? null,
        readiness:
          work.error || calc.error ? "blocked" : work.loading || calc.loading ? "pending" : "ready",
      }}
      verbs={[
        <ReviewedCommandButton
          key="losses"
          command={handle("sheet.apply")}
          label="Write to Revit"
          target={target}
          refusal={readOnly ?? (target ? null : "Open a Revit project document")}
          onDone={() => {
            calc.refresh();
            rosterRead.refresh();
          }}
        />,
      ]}
      timeline={timeline.owner}
      recorded={
        <RecordedPoints
          document={documentKey}
          route="fans"
          address={historyAddress}
          snapshot={recorded}
          compare={compare}
          onRestore={recorded ? onRestoreRecorded : undefined}
        />
      }
      subjectDoor={fanSubject.door}
    >
      <PaneFloorBoundary>
        <PaneSplit
          id="fans-outer"
          axis="horizontal"
          grow
          resize={{ target: "start", defaultSize: 420, minSize: 280 }}
          start={
            <PaneSplit
              id="fans-left"
              axis="vertical"
              grow
              resize={{ target: "end", defaultSize: 360, minSize: 180 }}
              start={
                <Pane title="Fans" scroll="auto" busy={rosterRead.loading}>
                  <ProductPaneScope
                    route="fans"
                    documentKey={documentKey}
                    value={rosterRead.reading}
                    selected={focusSelected}
                    members={members}
                    references={references}
                  >
                    <RosterBody ctx={rosterCtx} />
                  </ProductPaneScope>
                </Pane>
              }
              end={
                <Pane title="Inputs" scroll="auto" busy={calc.loading}>
                  <ProductPaneScope
                    route="fans"
                    documentKey={documentKey}
                    value={calc.reading}
                    selected={focusSelected}
                    members={members}
                    references={references}
                  >
                    <Sheet
                      slot={fansCalc}
                      work={work}
                      read={calc.value}
                      reading={calc.reading}
                      rows={fanSubject.ids}
                      target={target}
                      search={search}
                      readOnly={readOnly}
                      onWorkOutcome={(outcome) => setNotice(outcome.ok ? null : outcome.error)}
                    />
                  </ProductPaneScope>
                </Pane>
              }
            />
          }
          end={
            <PaneSplit
              id="fans-right"
              axis="vertical"
              grow
              resize={{ target: "start", defaultSize: 360, minSize: 200 }}
              start={
                <ProductPaneScope
                  route="fans"
                  documentKey={documentKey}
                  value={calc.reading}
                  selected={focusSelected}
                  members={members}
                  references={references}
                >
                  <Suspense fallback={<PaneLoading what="3D fan scene" />}>
                    <FanPicture
                      ctx={drawCtx}
                      scope={{ kind: "subjects", refs: [] }}
                      picture={(parts) => (
                        <ModelPictureView
                          doc={documentKey}
                          name="Fans"
                          page={pose.page}
                          onPage={pose.setPage}
                          parts={parts}
                          compareDigests
                          evaluation={calc.reading.publication?.evaluation ?? ""}
                          current={calc.reading.state === "ready"}
                        />
                      )}
                    />
                  </Suspense>
                </ProductPaneScope>
              }
              end={
                <Pane title="Ledger" scroll="auto" busy={calc.loading}>
                  <ProductPaneScope
                    route="fans"
                    documentKey={documentKey}
                    value={calc.reading}
                    selected={focusSelected}
                    members={members}
                    references={references}
                  >
                    <LedgerBody ctx={drawCtx} />
                  </ProductPaneScope>
                </Pane>
              }
            />
          }
        />
      </PaneFloorBoundary>
    </WorkRoute>
  );
}
