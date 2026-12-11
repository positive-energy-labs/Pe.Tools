import { lazy, Suspense, useMemo, type ComponentProps } from "react";
import { createFileRoute } from "@tanstack/react-router";
import type { Many, SubjectRefCode } from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { DUCTS_DETAIL_LIMIT } from "@pe/duct-systems-contract/ducts-read";
import { ductSystemsWork } from "@pe/duct-systems-contract/product";
import { useDuctAttention } from "@pe/ducts-web/attention";
import { describeInputHistory } from "@pe/ducts-web/calc/input-history.neutral";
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
import { Loading, Pane, Split } from "@pe/ui/pane";
import { ReviewedCommandButton } from "#/work/command-button";
import { RecordedPoints } from "#/work/history-rail";
import { useHostRead } from "#/work/host-read";
import {
  PaneScope,
  RouteWorkBoundary,
  parseListSearch,
  useRouteWork,
  type RouteWorkNav,
} from "#/work/route-work";
import { ModelPictureView } from "#/work/picture";
import { Sheet } from "#/work/sheet";
import { useSubjectParam } from "#/work/subject-param";
import { WorkRoute } from "#/work/work-route";

const NetworkPicture = lazy(() =>
  import("@pe/duct-systems-web/screen/screen").then((module) => ({
    default: module.NetworkPicture,
  })),
);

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

export const Route = createFileRoute("/duct-systems")({
  component: DuctSystemsRoute,
});

export function DuctSystemsRoute() {
  return (
    <RouteWorkBoundary path="/duct-systems">
      {(nav) => <DuctSystemsScreen nav={nav} />}
    </RouteWorkBoundary>
  );
}

function DuctSystemsScreen({ nav }: { nav: RouteWorkNav }) {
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
  const hvac = useRouteWork({
    route: "duct-systems",
    peerRoute: "fans",
    schema: ductSystemsWork.schema,
    restoreLabel: "Restore recorded Ducts Work",
    nav,
    describeEdit: (history) => describeInputHistory(history as never),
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
      work: { key: hvac.work.key, revision: hvac.work.revision },
      refusal: hvac.readOnly,
      present: (result) => present(result, evidence() as never),
      onDone: refreshAll,
    }) satisfies ComponentProps<typeof ReviewedCommandButton>;
  const verbs = [
    verb("--pe.duct-systems.write", "sheet.apply", "Write to Revit", presentLosses),
    verb("--pe.duct-systems.heal", "ducts.apply-heal", "Heal", presentHeal),
    verb("--pe.duct-systems.assign-fan", "ducts.apply-assign-fan", "Make the fan", presentFan),
  ];

  const systemSearch = useMemo(() => parseListSearch(params.get("systemSearch")), [params]);
  const treeSearch = useMemo(() => parseListSearch(params.get("treeSearch")), [params]);
  const rulingSearch = useMemo(() => parseListSearch(params.get("rulingSearch")), [params]);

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

  const attention = useDuctAttention(
    pricing.value?.network ?? network.value ?? undefined,
    hvac.pose.selectedIds,
  );
  const hasSubject = systemSubject.ids.length > 0 || systemSubject.value.kind === "all";

  return (
    <WorkRoute
      route="duct-systems"
      documentKey={documentKey}
      revision={hvac.work.revision}
      status={hvac.statusOf(pricing, "Loading Ducts…")}
      verbs={verbs.map((v) => (
        <ReviewedCommandButton key={v.name} {...v} />
      ))}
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
                <PaneScope
                  route="duct-systems"
                  documentKey={documentKey}
                  value={roster.reading}
                  attention={attention}
                >
                  <SystemsPane pane={pane} roster={roster.reading} systemSearch={systemSearch} />
                </PaneScope>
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
                      <PaneScope
                        route="duct-systems"
                        documentKey={documentKey}
                        value={pricing.reading}
                        attention={attention}
                      >
                        <TreePane pane={pane} treeSearch={treeSearch} />
                      </PaneScope>
                    </Pane>
                  ) : (
                    <Pane
                      id="e-rules-all"
                      title="All-systems rules"
                      help={HELP.allRules}
                      scroll="auto"
                      busy={pricing.loading}
                    >
                      <PaneScope
                        route="duct-systems"
                        documentKey={documentKey}
                        value={pricing.reading}
                        attention={attention}
                      >
                        <AllRulesBody pane={pane} />
                      </PaneScope>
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
                    <PaneScope
                      route="duct-systems"
                      documentKey={documentKey}
                      value={pricing.reading}
                      attention={attention}
                    >
                      <Sheet
                        slot={designCalc}
                        work={hvac.work}
                        read={pricing.value}
                        rows={systemSubject.ids}
                        target={target}
                        search={search}
                        readOnly={hvac.readOnly}
                        onWorkOutcome={hvac.onWorkOutcome}
                      />
                    </PaneScope>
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
                    <PaneScope
                      route="duct-systems"
                      documentKey={documentKey}
                      value={pricing.reading}
                      attention={attention}
                    >
                      <Suspense fallback={<Loading what="loading 3D duct scene" />}>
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
                    </PaneScope>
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
                      <PaneScope
                        route="duct-systems"
                        documentKey={documentKey}
                        value={pricing.reading}
                        attention={attention}
                      >
                        <RulesBody pane={pane} />
                      </PaneScope>
                    </Pane>
                  ) : (
                    <Pane
                      id="e-rules-all"
                      title="All-systems rules"
                      help={HELP.allRules}
                      scroll="auto"
                      busy={pricing.loading}
                    >
                      <PaneScope
                        route="duct-systems"
                        documentKey={documentKey}
                        value={pricing.reading}
                        attention={attention}
                      >
                        <AllRulesBody pane={pane} />
                      </PaneScope>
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
                <PaneScope
                  route="duct-systems"
                  documentKey={documentKey}
                  value={pricing.reading}
                  attention={attention}
                >
                  <InboxBody pane={pane} rulingSearch={rulingSearch} />
                </PaneScope>
              </Pane>
            }
          />
        }
      />
    </WorkRoute>
  );
}
