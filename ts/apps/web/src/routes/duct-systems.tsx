import { lazy, Suspense, useMemo, useState, type ComponentProps } from "react";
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
import { Loading, Pane, Split } from "@pe/ui/pane";
import "#/ui.css";
import { ReviewedCommandButton } from "#/work/command-button";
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

/** Each region's purpose, read by the Foldout manual from the pane's `id` and `help`. */
const HELP = {
  systems: "Choose a system to inspect",
  tree: "Inspect the opened systems and their runs",
  design: "Stage the design criteria and friction rate over the firm file",
  picture: "Inspect the model or schematic",
  allRules: "Price every read fitting type",
  rules: "Price this system's fitting types",
  rulings: "Review assumptions and planned writes",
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

  // The contract maps the Page's open set to the read's input (system keys); the raw open set fails it.
  const scopeArgs = useMemo(
    () =>
      pricingRead.args({
        // The door writes subject codes (`systemCode`), so the open set's ids are codes.
        system: systemSubject.value as Parameters<typeof pricingRead.args>[0]["system"],
        fan: fanScope,
      }),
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

  const verb = (
    name: `--pe.duct-systems.${string}`,
    command: Parameters<typeof handle>[0],
    label: string,
    present: (result: unknown, evidence: never) => { sentence: string; rows: string[] },
  ) =>
    ({
      name,
      command: handle(command),
      label,
      target,
      work: { key: work.key, revision: work.revision },
      refusal: readOnly,
      present: (result) => present(result, evidence() as never),
      onDone: refreshAll,
    }) satisfies ComponentProps<typeof ReviewedCommandButton>;
  const verbs = [
    verb("--pe.duct-systems.write", "sheet.apply", "Write to Revit", presentLosses),
    verb("--pe.duct-systems.heal", "ducts.apply-heal", "Heal", presentHeal),
    verb("--pe.duct-systems.assign-fan", "ducts.apply-assign-fan", "Make the fan", presentFan),
  ];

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
        verbs: {},
        readOnly,
        onWorkOutcome: (outcome) => setNotice(outcome.ok ? null : outcome.error),
        refresh: refreshAll,
      }) as unknown as DuctsDrawContext,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pageState, pose, setParams, target, pricing.reading, readsMap, work, readOnly],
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
      verbs={verbs.map((v) => (
        <ReviewedCommandButton key={v.name} {...v} />
      ))}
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
      <Split
        id="ducts-outer"
        axis="row"
        sized={{ side: "start", px: 420, max: 760 }}
        startSide={{ floor: 280 }}
        start={
          <Split
            id="ducts-left"
            axis="column"
            sized={{ side: "start", px: 240 }}
            startSide={{ floor: 160 }}
            start={
              <Pane
                id="e-systems"
                title="Systems"
                help={HELP.systems}
                scroll="clip"
                busy={roster.loading}
              >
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
              <Split
                id="ducts-left-lower"
                axis="column"
                sized={{ side: "end", px: 220 }}
                endSide={{ floor: 140 }}
                start={
                  hasSubject ? (
                    <Pane
                      id="e-sidebar"
                      title="System tree"
                      help={HELP.tree}
                      scroll="clip"
                      busy={pricing.loading}
                    >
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
                    <Pane
                      id="e-rules-all"
                      title="All-systems rules"
                      help={HELP.allRules}
                      scroll="auto"
                      busy={pricing.loading}
                    >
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
                  <Pane
                    id="design"
                    title="Design"
                    help={HELP.design}
                    scroll="auto"
                    busy={pricing.loading}
                  >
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
          <Split
            id="ducts-right"
            axis="row"
            sized={{ side: "end", px: 340, max: 520 }}
            endSide={{ floor: 260 }}
            start={
              <Split
                id="ducts-center"
                axis="column"
                sized={{ side: "end", px: 176 }}
                endSide={{ floor: 120 }}
                start={
                  <Pane
                    id="e-picture"
                    title="Picture"
                    help={HELP.picture}
                    head={false}
                    body="flush"
                    scroll="clip"
                  >
                    <ProductPaneScope
                      route="duct-systems"
                      documentKey={documentKey}
                      value={pricing.reading}
                      selected={focusSelected}
                      members={members}
                      references={references}
                    >
                      <Suspense fallback={<Loading what="loading 3D duct scene" />}>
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
                  </Pane>
                }
                end={
                  hasSubject ? (
                    <Pane
                      id="e-rules"
                      title="This system’s rules"
                      help={HELP.rules}
                      scroll="auto"
                      busy={pricing.loading}
                    >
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
                    <Pane
                      id="e-rules-all"
                      title="All-systems rules"
                      help={HELP.allRules}
                      scroll="auto"
                      busy={pricing.loading}
                    >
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
              <Pane
                id="e-inbox"
                title="Rulings"
                help={HELP.rulings}
                scroll="clip"
                busy={pricing.loading}
              >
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
    </WorkRoute>
  );
}
