import { lazy, Suspense, useMemo } from "react";
import { createFileRoute } from "@tanstack/react-router";
import type { Many, SubjectRefCode } from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { DUCTS_DETAIL_LIMIT } from "@pe/duct-systems-contract/ducts-read";
import { ductSystemsWork } from "@pe/duct-systems-contract/product";
import { presentFan, presentHeal, presentLosses } from "@pe/ducts-web/reviews";
import {
  network as networkRead,
  pricing as pricingRead,
  roster as rosterReadDef,
  type DuctsNetworkData,
  type DuctsPaneProps,
  type DuctsPricingData,
  type DuctsRosterData,
} from "@pe/duct-systems-web/context";
import { designCalc } from "@pe/duct-systems-web/design-calc";
import {
  AllRulesBody,
  InboxBody,
  RulesBody,
  SystemsPane,
  TreePane,
} from "@pe/duct-systems-web/screen/screen";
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

const NetworkPicture = lazy(() =>
  import("@pe/duct-systems-web/screen/screen").then((module) => ({
    default: module.NetworkPicture,
  })),
);

const DUCT_SYSTEMS_TEACHING: TeachingLayout = {
  id: "ducts-root",
  axis: "horizontal",
  target: "start",
  size: 420,
  minSize: 280,
  start: {
    id: "ducts-left",
    axis: "vertical",
    target: "start",
    size: 240,
    start: { id: "e-systems", label: "Systems", purpose: "Choose a system to inspect" },
    end: {
      id: "ducts-left-lower",
      axis: "vertical",
      target: "end",
      size: 220,
      start: {
        id: "e-sidebar",
        label: "System tree",
        purpose: "Inspect the opened systems and their runs",
      },
      end: {
        id: "design",
        label: "Design",
        purpose: "Stage the design criteria and friction rate over the firm file",
      },
    },
  },
  end: {
    id: "ducts-right",
    axis: "horizontal",
    target: "end",
    size: 340,
    minSize: 260,
    start: {
      id: "ducts-center",
      axis: "vertical",
      target: "end",
      size: 200,
      start: { id: "e-picture", label: "Picture", purpose: "Inspect the model or schematic" },
      end: {
        id: "e-rules-all",
        label: "All-systems rules",
        purpose: "Price every read fitting type",
      },
    },
    end: { id: "e-inbox", label: "Rulings", purpose: "Review assumptions and planned writes" },
  },
};

export const Route = createFileRoute("/duct-systems")({
  component: DuctSystemsRoute,
});

export function DuctSystemsRoute() {
  return (
    <HvacRouteBoundary path="/duct-systems">
      {(nav) => <DuctSystemsScreen nav={nav} />}
    </HvacRouteBoundary>
  );
}

function DuctSystemsScreen({ nav }: { nav: HvacRouteNav }) {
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
  const systemSubject = useSubjectParam("system", params, setParams, { max: DUCTS_DETAIL_LIMIT });
  const hvac = useHvacRoute({
    route: "duct-systems",
    peerRoute: "fans",
    schema: ductSystemsWork.schema,
    restoreLabel: "Restore recorded Ducts Work",
    nav,
  });

  const fanParam = params.get("fan") ?? "";
  const fanScope = useMemo(() => {
    if (!fanParam) return null;
    try {
      return JSON.parse(fanParam);
    } catch {
      return null;
    }
  }, [fanParam]);

  const scopeArgs = useMemo(
    () => ({ system: systemSubject.value, fan: fanScope }),
    [systemSubject.value, fanScope],
  );

  const roster = useHostRead<DuctsRosterData>(rosterReadDef, target || fixture ? {} : null, {
    target,
    fixture,
    watchWorks: hvac.watchWorks,
  });
  const network = useHostRead<DuctsNetworkData>(networkRead, target || fixture ? scopeArgs : null, {
    target,
    fixture,
    watchWorks: hvac.watchWorks,
  });
  const pricing = useHostRead<DuctsPricingData>(pricingRead, target || fixture ? scopeArgs : null, {
    target,
    fixture,
    watchWorks: hvac.watchWorks,
  });

  const evidence = () => ({
    page: { stage: "network" as const },
    work: hvac.work.doc as never,
    heal: pricing.value ? (pricing.value.analysis.heal as never) : null,
    readings: {
      ducts: { value: pricing.value?.network as never },
      fansWork: { value: pricing.value?.fansWork as never },
    },
  });

  const refreshAll = () => {
    pricing.refresh();
    network.refresh();
    roster.refresh();
  };

  const lossesVerb = useReviewedCommand({
    command: handle("sheet.apply"),
    label: "Write to Revit",
    target,
    refusal: hvac.writeRefusal,
    present: (result) => presentLosses(result as never, evidence()),
    onDone: refreshAll,
  });
  const healVerb = useReviewedCommand({
    command: handle("ducts.apply-heal"),
    label: "Heal",
    target,
    refusal: hvac.writeRefusal,
    present: (result) => presentHeal(result as never, evidence()),
    onDone: refreshAll,
  });
  const assignVerb = useReviewedCommand({
    command: handle("ducts.apply-assign-fan"),
    label: "Make the fan",
    target,
    refusal: hvac.writeRefusal,
    present: (result) => presentFan(result as never, evidence()),
    onDone: refreshAll,
  });

  const systemSearch = useMemo(() => parseListSearch(params.get("systemSearch")), [params]);
  const systemSort = parseSort(params.get("systemSort"));
  const treeSearch = useMemo(() => parseListSearch(params.get("treeSearch")), [params]);
  const treeSort = parseSort(params.get("treeSort"));
  const rulingSearch = useMemo(() => parseListSearch(params.get("rulingSearch")), [params]);
  const rulingSort = parseSort(params.get("rulingSort"));

  const pane: DuctsPaneProps = {
    target,
    pricing: pricing.reading,
    network: network.reading,
    work: {
      state: hvac.workState,
      revision: hvac.work.revision ?? null,
      at: hvac.cellAt,
      patch: hvac.patchWork,
    },
    system: systemSubject.value as Many<SubjectRefCode>,
    fan: fanScope,
    pose: hvac.pose.page,
    selected: hvac.pose.selectedIds,
    onSelect: hvac.select,
    onPose: hvac.pose.setPage,
    onQuery: hvac.onQuery,
  };

  const snapshot = pricing.value?.network ?? network.value ?? undefined;
  const attention = useDuctAttention(snapshot, hvac.pose.selectedIds);
  const hasSubject = systemSubject.ids.length > 0 || systemSubject.value.kind === "all";

  return (
    <WorkRoute
      route="duct-systems"
      teaching={DUCT_SYSTEMS_TEACHING}
      documentKey={documentKey}
      revision={hvac.work.revision}
      status={hvac.statusOf(pricing, "Loading Ducts…")}
      verbs={[
        <PreviewAction key="losses" handle={lossesVerb} label="Write to Revit" />,
        <PreviewAction key="heal" handle={healVerb} label="Heal" />,
        <PreviewAction key="assign" handle={assignVerb} label="Make the fan" />,
      ]}
      timeline={hvac.timeline.owner}
      recorded={
        <RecordedPoints
          document={documentKey}
          route="duct-systems"
          address={historyAddress}
          snapshot={recorded}
          compare={compare}
          onRestore={recorded ? hvac.onRestoreRecorded : undefined}
        />
      }
      subjectDoor={systemSubject.door}
    >
      <PaneFloorBoundary>
        <PaneSplit
          id="ducts-outer"
          axis="horizontal"
          grow
          resize={{ target: "start", defaultSize: 420, minSize: 280, maxSize: 760 }}
          start={
            <PaneSplit
              id="ducts-left"
              axis="vertical"
              grow
              resize={{ target: "start", defaultSize: 240, minSize: 160 }}
              start={
                <Pane title="Systems" scroll="auto" busy={roster.loading}>
                  <HvacPaneScope
                    route="duct-systems"
                    documentKey={documentKey}
                    value={roster.reading}
                    attention={attention}
                  >
                    <SystemsPane
                      pane={pane}
                      roster={roster.reading}
                      systemSearch={systemSearch}
                      systemSort={systemSort}
                    />
                  </HvacPaneScope>
                </Pane>
              }
              end={
                <PaneSplit
                  id="ducts-left-lower"
                  axis="vertical"
                  grow
                  resize={{ target: "end", defaultSize: 220, minSize: 140 }}
                  start={
                    hasSubject ? (
                      <Pane title="System tree" scroll="auto" busy={pricing.loading}>
                        <HvacPaneScope
                          route="duct-systems"
                          documentKey={documentKey}
                          value={pricing.reading}
                          attention={attention}
                        >
                          <TreePane pane={pane} treeSearch={treeSearch} treeSort={treeSort} />
                        </HvacPaneScope>
                      </Pane>
                    ) : (
                      <Pane title="All-systems rules" scroll="auto" busy={pricing.loading}>
                        <HvacPaneScope
                          route="duct-systems"
                          documentKey={documentKey}
                          value={pricing.reading}
                          attention={attention}
                        >
                          <AllRulesBody pane={pane} />
                        </HvacPaneScope>
                      </Pane>
                    )
                  }
                  end={
                    <Pane title="Design" scroll="auto" busy={pricing.loading}>
                      <HvacPaneScope
                        route="duct-systems"
                        documentKey={documentKey}
                        value={pricing.reading}
                        attention={attention}
                      >
                        <Sheet
                          slot={designCalc}
                          work={hvac.work}
                          read={pricing.value}
                          reading={pricing.reading}
                          rows={systemSubject.ids}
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
            />
          }
          end={
            <PaneSplit
              id="ducts-right"
              axis="horizontal"
              grow
              resize={{ target: "end", defaultSize: 340, minSize: 260, maxSize: 520 }}
              start={
                <PaneSplit
                  id="ducts-center"
                  axis="vertical"
                  grow
                  resize={{ target: "end", defaultSize: 176, minSize: 120 }}
                  start={
                    <HvacPaneScope
                      route="duct-systems"
                      documentKey={documentKey}
                      value={pricing.reading}
                      attention={attention}
                    >
                      <Suspense fallback={<PaneLoading what="3D duct scene" />}>
                        <NetworkPicture
                          pane={pane}
                          rulingSearch={rulingSearch}
                          picture={(parts) => (
                            <ModelPictureView
                              doc={documentKey}
                              name="Ducts"
                              page={hvac.pose.page}
                              onPage={hvac.pose.setPage}
                              parts={parts}
                              compareDigests
                              evaluation={network.reading.publication?.evaluation ?? ""}
                              current={network.reading.state === "ready"}
                            />
                          )}
                        />
                      </Suspense>
                    </HvacPaneScope>
                  }
                  end={
                    hasSubject ? (
                      <Pane title="This system’s rules" scroll="auto" busy={pricing.loading}>
                        <HvacPaneScope
                          route="duct-systems"
                          documentKey={documentKey}
                          value={pricing.reading}
                          attention={attention}
                        >
                          <RulesBody pane={pane} />
                        </HvacPaneScope>
                      </Pane>
                    ) : (
                      <Pane title="All-systems rules" scroll="auto" busy={pricing.loading}>
                        <HvacPaneScope
                          route="duct-systems"
                          documentKey={documentKey}
                          value={pricing.reading}
                          attention={attention}
                        >
                          <AllRulesBody pane={pane} />
                        </HvacPaneScope>
                      </Pane>
                    )
                  }
                />
              }
              end={
                <Pane title="Rulings" scroll="auto" busy={pricing.loading}>
                  <HvacPaneScope
                    route="duct-systems"
                    documentKey={documentKey}
                    value={pricing.reading}
                    attention={attention}
                  >
                    <InboxBody pane={pane} rulingSearch={rulingSearch} rulingSort={rulingSort} />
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
