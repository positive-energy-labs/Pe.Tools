import { lazy, Suspense, useMemo } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { cellPatches } from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { fanWriteScopeMessage, fansDocumentSchema } from "@pe/fans-contract/fans";
import { FAN_DETAIL_LIMIT } from "@pe/fans-contract/fans-read";
import { fanEditPatches, type FansCalcEdits } from "@pe/fans-contract/product";
import { stableFanKey } from "@pe/ducts-web/calc/model";
import { presentLosses } from "@pe/ducts-web/reviews";
import { fansCalc } from "@pe/fans-web/calc";
import { calc as calcRead, roster as rosterReadDef, type FansCalcData } from "@pe/fans-web/context";
import { LedgerBody, RosterBody } from "@pe/fans-web/mount";
import { Pane, PaneFloorBoundary, PaneLoading, PaneSplit } from "@pe/kit/lang/pane";
import type { TeachingLayout } from "@pe/kit/lang/teach";
import { PreviewAction } from "@pe/kit/lang/write-action";
import { useReviewedCommand } from "#/work/command-button";
import { RecordedPoints } from "#/work/history-rail";
import { useHostRead } from "#/work/host-read";
import {
  HvacPaneScope,
  HvacRouteBoundary,
  parseListSearch,
  parseSort,
  useDuctAttention,
  useHvacRoute,
  type HvacRouteNav,
} from "#/work/hvac-route";
import { ModelPictureView } from "#/work/picture";
import { Sheet } from "#/work/sheet";
import { useSubjectParam } from "#/work/subject-param";
import { WorkRoute } from "#/work/work-route";

const FanPicture = lazy(() =>
  import("@pe/fans-web/picture").then((module) => ({ default: module.FanPicture })),
);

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

export const Route = createFileRoute("/fans")({
  component: FansRoute,
});

export function FansRoute() {
  return <HvacRouteBoundary path="/fans">{(nav) => <FansScreen nav={nav} />}</HvacRouteBoundary>;
}

function FansScreen({ nav }: { nav: HvacRouteNav }) {
  const {
    params,
    search,
    setParams,
    historyAddress,
    documentKey,
    target,
    fixture,
    compare,
    recorded,
  } = nav;
  const fanSubject = useSubjectParam("fan", params, setParams, { max: FAN_DETAIL_LIMIT });
  const hvac = useHvacRoute({
    route: "fans",
    peerRoute: "duct-systems",
    schema: fansDocumentSchema,
    restoreLabel: "Restore recorded Fans Work",
    nav,
  });

  const rosterArgs = useMemo(() => ({ fan: [] as string[] }), []);
  const calcArgs = useMemo(
    () => ({
      fan: fanSubject.value.kind === "all" ? ("all" as const) : [...fanSubject.value.ids],
    }),
    [fanSubject.value],
  );

  const rosterRead = useHostRead<FansCalcData>(
    rosterReadDef,
    target || fixture ? rosterArgs : null,
    { target, fixture, watchWorks: hvac.watchWorks },
  );
  const calc = useHostRead<FansCalcData>(calcRead, target || fixture ? calcArgs : null, {
    target,
    fixture,
    watchWorks: hvac.watchWorks,
  });

  const refreshAll = () => {
    calc.refresh();
    rosterRead.refresh();
  };

  const lossesVerb = useReviewedCommand({
    command: handle("sheet.apply"),
    label: "Write to Revit",
    target,
    refusal: hvac.writeRefusal,
    prepare: async () => {
      if (hvac.work.doc?.writeIntent.edit?.value?.walk) return {};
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
      const patches = cellPatches([], "writeIntent", (hvac.work.doc?.writeIntent ?? {}) as never, {
        kind: "set",
        rung: { value: { walk: { unitId: port.unitId, portIndex: port.portIndex } } },
      });
      const outcome = await hvac.work.apply(patches, { label: "Write scope" });
      if (!outcome.ok) {
        hvac.setNotice(outcome.error);
        throw Error(outcome.error);
      }
      return {};
    },
    present: (result) =>
      presentLosses(result as never, {
        page: { stage: "calc" },
        readings: {
          calcSnapshot: { value: calc.value?.calcSnapshot as never },
          fansWork: { value: hvac.work.doc as never },
        },
      }),
    onDone: refreshAll,
  });

  const rosterSearch = useMemo(() => parseListSearch(params.get("rosterSearch")), [params]);
  const rosterSort = parseSort(params.get("rosterSort"));
  const attention = useDuctAttention(calc.value?.calcSnapshot, hvac.pose.selectedIds);
  const onEdit = (edits: FansCalcEdits, history?: unknown) =>
    hvac.patchWork(fanEditPatches(edits), history);

  return (
    <WorkRoute
      route="fans"
      teaching={FANS_TEACHING}
      documentKey={documentKey}
      revision={hvac.work.revision}
      status={hvac.statusOf(calc, "Loading Fans…")}
      verbs={[<PreviewAction key="losses" handle={lossesVerb} label="Write to Revit" />]}
      timeline={hvac.timeline.owner}
      recorded={
        <RecordedPoints
          document={documentKey}
          route="fans"
          address={historyAddress}
          snapshot={recorded}
          compare={compare}
          onRestore={recorded ? hvac.onRestoreRecorded : undefined}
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
                  <HvacPaneScope
                    route="fans"
                    documentKey={documentKey}
                    value={rosterRead.reading}
                    attention={attention}
                  >
                    <RosterBody
                      roster={rosterRead.reading}
                      calc={calc.reading}
                      target={target}
                      fan={fanSubject.value}
                      rosterSearch={rosterSearch}
                      rosterSort={rosterSort}
                      onQuery={(nextSearch, nextSort) =>
                        hvac.onQuery({ rosterSearch: nextSearch, rosterSort: nextSort })
                      }
                      onSelect={hvac.select}
                    />
                  </HvacPaneScope>
                </Pane>
              }
              end={
                <Pane title="Inputs" scroll="auto" busy={calc.loading}>
                  <HvacPaneScope
                    route="fans"
                    documentKey={documentKey}
                    value={calc.reading}
                    attention={attention}
                  >
                    <Sheet
                      slot={fansCalc}
                      work={hvac.work}
                      read={calc.value}
                      reading={calc.reading}
                      rows={fanSubject.ids}
                      target={target}
                      search={search}
                      readOnly={hvac.readOnly}
                      onWorkOutcome={hvac.onWorkOutcome}
                    />
                  </HvacPaneScope>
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
                <HvacPaneScope
                  route="fans"
                  documentKey={documentKey}
                  value={calc.reading}
                  attention={attention}
                >
                  <Suspense fallback={<PaneLoading what="3D fan scene" />}>
                    <FanPicture
                      calc={calc.reading}
                      target={target}
                      fan={fanSubject.value}
                      pose={hvac.pose.page}
                      onPose={hvac.pose.setPage}
                      selected={hvac.pose.selectedIds}
                      onSelect={hvac.select}
                      picture={(parts) => (
                        <ModelPictureView
                          doc={documentKey}
                          name="Fans"
                          page={hvac.pose.page}
                          onPage={hvac.pose.setPage}
                          parts={parts}
                          compareDigests
                          evaluation={calc.reading.publication?.evaluation ?? ""}
                          current={calc.reading.state === "ready"}
                        />
                      )}
                    />
                  </Suspense>
                </HvacPaneScope>
              }
              end={
                <Pane title="Ledger" scroll="auto" busy={calc.loading}>
                  <HvacPaneScope
                    route="fans"
                    documentKey={documentKey}
                    value={calc.reading}
                    attention={attention}
                  >
                    <LedgerBody
                      calc={calc.reading}
                      target={target}
                      selected={hvac.pose.selectedIds}
                      onSelect={hvac.select}
                      onEdit={onEdit}
                    />
                  </HvacPaneScope>
                </Pane>
              }
            />
          }
        />
      </PaneFloorBoundary>
    </WorkRoute>
  );
}
