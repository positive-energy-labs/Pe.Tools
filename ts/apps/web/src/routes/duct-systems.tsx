import { lazy, Suspense, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  bindWork,
  emptyListSearch,
  type JsonValue,
  type RouteStatePatch,
} from "@pe/agent-contracts";
import { handle } from "@pe/agent-contracts/handle";
import { DUCTS_DETAIL_LIMIT } from "@pe/duct-systems-contract/ducts-read";
import { ductSystemsWork, product } from "@pe/duct-systems-contract/product";
import type { DuctsCalcEdits } from "@pe/ducts-contract/duct-inputs";
import { editPatches } from "@pe/ducts-domain/calc/edits";
import { describeInputHistory } from "@pe/ducts-web/calc/input-history.neutral";
import { cellMembers, selectedKeys } from "@pe/ducts-web/cell-focus";
import { ductElements } from "@pe/ducts-web/identity";
import { presentFan, presentHeal, presentLosses } from "@pe/ducts-web/reviews";
import { designCalc } from "@pe/duct-systems-web/design-calc";
import {
  network as networkRead,
  pricing as pricingRead,
  roster as rosterReadDef,
  type DuctsDrawContext,
  type DuctsSystemsContext,
} from "@pe/duct-systems-web/context";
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

const NetworkPicture = lazy(() =>
  import("@pe/duct-systems-web/screen/screen").then((module) => ({
    default: module.NetworkPicture,
  })),
);

type PricingData = NonNullable<z.output<typeof pricingRead.output>["value"]>["data"];
type NetworkData = NonNullable<z.output<typeof networkRead.output>["value"]>["data"];
type RosterData = NonNullable<z.output<typeof rosterReadDef.output>["value"]>["data"];
type DuctsWorkDoc = z.infer<typeof product.work.schema>;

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

function parseListSearch(raw: string | null) {
  if (!raw) return emptyListSearch();
  try {
    return JSON.parse(raw);
  } catch {
    return { ...emptyListSearch(), keywords: raw };
  }
}

export const Route = createFileRoute("/duct-systems")({
  component: DuctSystemsRoute,
});

export function DuctSystemsRoute() {
  const nav = useRouteSearchParams("/duct-systems");
  return (
    <HistoryBoundary address={nav.historyAddress}>
      {(snapshot) => <DuctSystemsScreen {...nav} recorded={snapshot} />}
    </HistoryBoundary>
  );
}

function DuctSystemsScreen({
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
  const systemSubject = useSubjectParam("system", params, setParams, { max: DUCTS_DETAIL_LIMIT });
  const pose = usePicturePose(params, setParams);
  const [notice, setNotice] = useState<string | null>(null);

  const work = useWork(workBinding, { route: "duct-systems", schema: ductSystemsWork.schema });
  const watchWorks = useMemo(
    () => [work.key, bindWork("fans", documentKey)],
    [work.key, documentKey],
  );
  const readOnly = recorded ? "Recorded snapshot is read-only" : null;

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

  const roster = useHostRead<RosterData>(rosterReadDef, target || fixture ? {} : null, {
    target,
    fixture,
    watchWorks,
  });
  const network = useHostRead<NetworkData>(networkRead, target || fixture ? scopeArgs : null, {
    target,
    fixture,
    watchWorks,
  });
  const pricing = useHostRead<PricingData>(pricingRead, target || fixture ? scopeArgs : null, {
    target,
    fixture,
    watchWorks,
  });

  const timeline = useWorkTimeline({
    works: [work.key],
    document: documentKey,
    route: "duct-systems",
    work,
    readOnly: Boolean(recorded),
  });

  const evidence = () => ({
    page: { stage: "network" as const },
    work: work.doc as never,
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
    refusal: readOnly ?? (target ? null : "Open a Revit project document"),
    present: (result) => presentLosses(result as never, evidence()),
    onDone: refreshAll,
  });
  const healVerb = useReviewedCommand({
    command: handle("ducts.apply-heal"),
    label: "Heal",
    target,
    refusal: readOnly ?? (target ? null : "Open a Revit project document"),
    present: (result) => presentHeal(result as never, evidence()),
    onDone: refreshAll,
  });
  const assignVerb = useReviewedCommand({
    command: handle("ducts.apply-assign-fan"),
    label: "Make the fan",
    target,
    refusal: readOnly ?? (target ? null : "Open a Revit project document"),
    present: (result) => presentFan(result as never, evidence()),
    onDone: refreshAll,
  });

  const selectedItems = useMemo(
    () => pose.selectedIds.map((id) => ({ kind: "focus" as const, id })),
    [pose.selectedIds],
  );
  const pageState = useMemo(
    () => ({
      ...pose.page,
      system: systemSubject.value,
      fan: fanScope,
      selected: selectedItems,
      systemSearch: parseListSearch(params.get("systemSearch")),
      systemSort: params.get("systemSort") === "name" ? "name" : "",
      treeSearch: parseListSearch(params.get("treeSearch")),
      treeSort: params.get("treeSort") === "name" ? "name" : "",
      rulesSearch: parseListSearch(params.get("rulesSearch")),
      rulesSort: params.get("rulesSort") === "name" ? "name" : "",
      allRulesSearch: parseListSearch(params.get("allRulesSearch")),
      allRulesSort: params.get("allRulesSort") === "name" ? "name" : "",
      rulingSearch: parseListSearch(params.get("rulingSearch")),
      rulingSort: params.get("rulingSort") === "name" ? "name" : "",
    }),
    [pose.page, systemSubject.value, fanScope, selectedItems, params],
  );

  const readsMap = useMemo(
    () =>
      new Map<string, typeof pricing.reading>([
        [pricingRead.key, pricing.reading],
        [networkRead.key, network.reading as typeof pricing.reading],
        [rosterReadDef.key, roster.reading as typeof pricing.reading],
      ]),
    [pricing.reading, network.reading, roster.reading],
  );

  const drawCtx = useMemo(
    () =>
      buildProductDrawContext<typeof pageState, PricingData, DuctsWorkDoc, DuctsCalcEdits>({
        route: "duct-systems",
        page: pageState,
        setPose: (patch) => pose.setPage(patch),
        setQuery: (patch) => {
          const next: Record<string, string | null> = {};
          for (const [k, v] of Object.entries(patch)) {
            if (v == null || v === "") next[k] = null;
            else next[k] = typeof v === "string" ? v : JSON.stringify(v);
          }
          setParams(next, { replace: true });
        },
        setSelected: (items) => pose.setSelected(items.map((item) => item.id)),
        target,
        value: pricing.reading,
        reads: readsMap,
        work,
        editPatches,
        describeEdit: describeInputHistory as never,
        verbs: { losses: lossesVerb, heal: healVerb, assign: assignVerb },
        readOnly,
        onWorkOutcome: (outcome) => setNotice(outcome.ok ? null : outcome.error),
        refresh: refreshAll,
      }) as unknown as DuctsDrawContext,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      pageState,
      pose,
      setParams,
      target,
      pricing.reading,
      readsMap,
      work,
      lossesVerb,
      healVerb,
      assignVerb,
      readOnly,
    ],
  );

  const systemsCtx = useMemo(
    () => ({ ...drawCtx, value: roster.reading }) as unknown as DuctsSystemsContext,
    [drawCtx, roster.reading],
  );

  const snapshot = pricing.value?.network ?? network.value ?? undefined;
  const elements = useMemo(() => ductElements(snapshot), [snapshot]);
  const focusSelected = useMemo(() => selectedKeys(pose.selectedIds), [pose.selectedIds]);
  const members = useMemo(() => cellMembers(focusSelected, elements), [focusSelected, elements]);
  const references = useMemo(
    () =>
      [...(snapshot?.nodes ?? []), ...(snapshot?.segments ?? [])].map(({ id, uniqueId }) => ({
        elementId: id,
        uniqueId,
      })),
    [snapshot],
  );

  const hasSubject = systemSubject.ids.length > 0 || systemSubject.value.kind === "all";

  const onRestoreRecorded = async (snap: import("#/work/history").HistorySnapshot) => {
    const saved = snap.work.find((entry) => entry.handle.key.route === "duct-systems");
    if (!saved) return;
    const parsed = ductSystemsWork.schema.safeParse(saved.doc);
    if (!parsed.success) return;
    const patches: RouteStatePatch[] = Object.entries(parsed.data).map(([key, value]) => ({
      path: [key],
      value: value as JsonValue,
    }));
    const outcome = await work.restore(patches, { label: "Restore recorded Ducts Work" });
    if (!outcome.ok) setNotice(outcome.error);
  };

  return (
    <WorkRoute
      route="duct-systems"
      teaching={DUCT_SYSTEMS_TEACHING}
      documentKey={documentKey}
      revision={work.revision}
      status={{
        says:
          notice ??
          work.error ??
          pricing.error ??
          (pricing.loading && !pricing.value ? "Loading Ducts…" : null),
        blocked: Boolean(notice || work.error || pricing.error),
        detail: notice ?? work.error ?? pricing.error ?? null,
        readiness:
          work.error || pricing.error
            ? "blocked"
            : work.loading || pricing.loading
              ? "pending"
              : "ready",
      }}
      verbs={[
        <PreviewAction key="losses" handle={lossesVerb} label="Write to Revit" />,
        <PreviewAction key="heal" handle={healVerb} label="Heal" />,
        <PreviewAction key="assign" handle={assignVerb} label="Make the fan" />,
      ]}
      timeline={timeline.owner}
      recorded={
        <RecordedPoints
          document={documentKey}
          route="duct-systems"
          address={historyAddress}
          snapshot={recorded}
          compare={compare}
          onRestore={recorded ? onRestoreRecorded : undefined}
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
                  <ProductPaneScope
                    route="duct-systems"
                    documentKey={documentKey}
                    value={roster.reading}
                    selected={focusSelected}
                    members={members}
                    references={references}
                  >
                    <SystemsPane ctx={systemsCtx} />
                  </ProductPaneScope>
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
                        <ProductPaneScope
                          route="duct-systems"
                          documentKey={documentKey}
                          value={pricing.reading}
                          selected={focusSelected}
                          members={members}
                          references={references}
                        >
                          <TreePane ctx={drawCtx} />
                        </ProductPaneScope>
                      </Pane>
                    ) : (
                      <Pane title="All-systems rules" scroll="auto" busy={pricing.loading}>
                        <ProductPaneScope
                          route="duct-systems"
                          documentKey={documentKey}
                          value={pricing.reading}
                          selected={focusSelected}
                          members={members}
                          references={references}
                        >
                          <AllRulesBody ctx={drawCtx} />
                        </ProductPaneScope>
                      </Pane>
                    )
                  }
                  end={
                    <Pane title="Design" scroll="auto" busy={pricing.loading}>
                      <ProductPaneScope
                        route="duct-systems"
                        documentKey={documentKey}
                        value={pricing.reading}
                        selected={focusSelected}
                        members={members}
                        references={references}
                      >
                        <Sheet
                          slot={designCalc}
                          work={work}
                          read={pricing.value}
                          reading={pricing.reading}
                          rows={systemSubject.ids}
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
                    <ProductPaneScope
                      route="duct-systems"
                      documentKey={documentKey}
                      value={pricing.reading}
                      selected={focusSelected}
                      members={members}
                      references={references}
                    >
                      <Suspense fallback={<PaneLoading what="3D duct scene" />}>
                        <NetworkPicture
                          ctx={drawCtx}
                          scope={{ kind: "subjects", refs: [] }}
                          picture={(parts) => (
                            <ModelPictureView
                              doc={documentKey}
                              name="Ducts"
                              page={pose.page}
                              onPage={pose.setPage}
                              parts={parts}
                              compareDigests
                              evaluation={network.reading.publication?.evaluation ?? ""}
                              current={network.reading.state === "ready"}
                            />
                          )}
                        />
                      </Suspense>
                    </ProductPaneScope>
                  }
                  end={
                    hasSubject ? (
                      <Pane title="This system’s rules" scroll="auto" busy={pricing.loading}>
                        <ProductPaneScope
                          route="duct-systems"
                          documentKey={documentKey}
                          value={pricing.reading}
                          selected={focusSelected}
                          members={members}
                          references={references}
                        >
                          <RulesBody ctx={drawCtx} />
                        </ProductPaneScope>
                      </Pane>
                    ) : (
                      <Pane title="All-systems rules" scroll="auto" busy={pricing.loading}>
                        <ProductPaneScope
                          route="duct-systems"
                          documentKey={documentKey}
                          value={pricing.reading}
                          selected={focusSelected}
                          members={members}
                          references={references}
                        >
                          <AllRulesBody ctx={drawCtx} />
                        </ProductPaneScope>
                      </Pane>
                    )
                  }
                />
              }
              end={
                <Pane title="Rulings" scroll="auto" busy={pricing.loading}>
                  <ProductPaneScope
                    route="duct-systems"
                    documentKey={documentKey}
                    value={pricing.reading}
                    selected={focusSelected}
                    members={members}
                    references={references}
                  >
                    <InboxBody ctx={drawCtx} />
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
