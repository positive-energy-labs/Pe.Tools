import { Suspense, useMemo, useState, type ComponentProps } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { type Many, type SubjectRefCode } from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { routeDeclarations } from "@pe/host-contracts/agent/route-manifest";
import { DUCTS_DETAIL_LIMIT } from "@pe/ducts-contract/duct-systems/ducts-read";
import { ductSystemsWork } from "@pe/ducts-contract/product/duct-systems";
import { useDuctAttention } from "@pe/ducts-web/attention";
import { describeInputHistory } from "@pe/ducts-web/calc/input-history.neutral";
import {
  presentFan,
  presentHeal,
  presentLosses,
  revitWarnings,
  withWarnings,
} from "@pe/ducts-web/reviews";
import {
  network as networkRead,
  pricing as pricingRead,
  roomTerminals as roomsRead,
  roster as rosterReadDef,
  type DuctsNetworkData,
  type DuctsPaneProps,
  type DuctsPricingData,
  type DuctsRosterData,
  type RoomTerminalsData,
} from "@pe/ducts-web/duct-systems/context";
import { ductCells } from "@pe/ducts-web/duct-systems/cell-names";
import { designCalc } from "@pe/ducts-web/duct-systems/design-calc";
import {
  AllRulesBody,
  InboxBody,
  NetworkPicture,
  RulesBody,
  SystemsPane,
  TreePane,
} from "@pe/ducts-web/duct-systems/screen/screen";
import { Scroll } from "@pe/ui/list";
import { Loading, Pane, Split } from "@pe/ui/pane";
import { useShellNavigation } from "#/frame/navigation";
import { cellWords, proposals, type CellWords } from "#/work/cell-words";
import { ReviewedCommandButton } from "#/work/command-button";
import { ReviewList } from "#/work/review-list";
import { useDisplayedRead, useRead } from "#/work/use-read";
import { recordDecision } from "#/work/recorded-decisions";
import { ModelPictureView } from "#/work/picture";
import { Sheet } from "#/work/sheet";
import {
  WorkRoute,
  openSet,
  picturePose,
  type WorkSurface,
  type WorkView,
} from "#/work/work-route";

const words = routeDeclarations["duct-systems"].manifest.panes;
const region = (id: keyof typeof words) => ({
  id,
  title: words[id].title,
  help: words[id].purpose,
});

export const Route = createFileRoute("/duct-systems")({
  component: DuctSystemsRoute,
});

function DuctSystemsRoute() {
  return (
    <WorkRoute
      route="duct-systems"
      work={{
        schema: ductSystemsWork.schema,
        restoreLabel: "Restore recorded Ducts Work",
        describeEdit: (history) => describeInputHistory(history as never),
      }}
      screen={useDuctSystemsScreen}
    />
  );
}

function useDuctSystemsScreen(
  hvac: WorkSurface<"duct-systems", typeof ductSystemsWork.schema>,
): WorkView {
  const { page, patch, selected, select, search, document: documentKey, target } = hvac.place;
  const systemSubject = useMemo(
    () => openSet(page.system, (system) => patch({ system }), { max: DUCTS_DETAIL_LIMIT }),
    [page.system, patch],
  );
  const pose = picturePose(page, selected, patch, select);
  const onSelect = (id: string) => void select(id ? [id] : []);
  const fanScope = page.fan ?? null;

  const scopeArgs = useMemo(
    () =>
      pricingRead.args({
        system: systemSubject.value as Parameters<typeof pricingRead.args>[0]["system"],
        fan: fanScope,
      }),
    [systemSubject.value, fanScope],
  );

  const roster = useRead<DuctsRosterData>(rosterReadDef, target ? {} : null, {
    target,
  });
  const network = useRead<DuctsNetworkData>(networkRead, target ? scopeArgs : null, {
    target,
  });
  const pricing = useRead<DuctsPricingData>(pricingRead, target ? scopeArgs : null, {
    target,
  });
  const [roomsAsked, setRoomsAsked] = useState(false);
  const rooms = useRead<RoomTerminalsData>(roomsRead, target && roomsAsked ? {} : null, {
    target,
  });
  const displayed = useDisplayedRead(pricing);

  const walked = pricing.data?.network ?? network.data;
  const cellOf = useMemo(() => ductCells(pricing.data, walked), [pricing.data, walked]);
  const cells = useMemo<CellWords>(() => {
    const plain = cellWords("duct-systems");
    return {
      label: (path, row) => cellOf(path).label ?? plain.label(path, row),
      kind: (path) => cellOf(path).kind ?? plain.kind(path),
    };
  }, [cellOf]);

  const reviewing = proposals(hvac.work.doc).length > 0;

  const evidence = () => ({
    page: { stage: "network" as const },
    work: hvac.work.doc as never,
    heal: pricing.data ? (pricing.data.analysis.heal as never) : null,
    readings: {
      ducts: { value: pricing.data?.network as never },
      fansWork: { value: pricing.data?.fansWork as never },
    },
  });

  const [warned, setWarned] = useState<string | null>(null);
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
      onDone: (outcome) =>
        setWarned(outcome.kind === "done" ? revitWarnings(outcome.result) : null),
      present: (result) => present(result, evidence() as never),
    }) satisfies ComponentProps<typeof ReviewedCommandButton>;
  const verbs = [
    verb("--pe.duct-systems.write", "sheet.apply", "Write to Revit", presentLosses),
    verb("--pe.duct-systems.heal", "ducts.apply-heal", "Heal", presentHeal),
    verb("--pe.duct-systems.assign-fan", "ducts.apply-assign-fan", "Make the fan", presentFan),
  ];

  const { systemSearch, treeSearch, rulingSearch } = page;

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
    record: recordDecision(target),
    rooms: { reading: roomsAsked ? rooms.reading : null, ask: () => setRoomsAsked(true) },
    system: systemSubject.value as Many<SubjectRefCode>,
    fan: fanScope,
    pose: pose.page,
    selected: selected,
    onSelect: onSelect,
    onPose: pose.setPage,
    onQuery: (change) => void patch(change),
  };

  const attention = useDuctAttention(pricing.data?.network ?? network.data ?? undefined, selected);
  const hasSubject = systemSubject.ids.length > 0 || systemSubject.value.kind === "all";
  const placed = useShellNavigation()?.active;
  const hydrating = !target && !placed;
  const pricingPending = hydrating || pricing.reading.state === "reading";
  const rosterPending = hydrating || roster.reading.state === "reading";
  const design = (
    <Pane {...region("design")} scroll="auto" busy={hydrating || pricing.status === "loading"}>
      {!pricingPending && (
        <Sheet
          slot={designCalc}
          work={hvac.work}
          read={pricing.data}
          search={search}
          readOnly={hvac.readOnly}
          onWorkOutcome={hvac.onWorkOutcome}
        />
      )}
    </Pane>
  );

  return {
    ...displayed,
    status: withWarnings(hvac.statusOf(pricing, "Loading Ducts…"), warned),
    verbs: verbs.map((v) => <ReviewedCommandButton key={v.name} {...v} />),
    subject: systemSubject.door,
    attention,
    panes: (
      <Split
        id="ducts-outer"
        axis="row"
        sized={{ side: "start", px: 420, max: 760 }}
        startSide={{ floor: 280 }}
        endSide={{ floor: reviewing ? 260 : 220 }}
        start={
          <Split
            id="ducts-left"
            axis="column"
            sized={{ side: "start", px: 240 }}
            startSide={{ floor: 160 }}
            start={
              <Pane
                {...region("e-systems")}
                scroll="clip"
                busy={hydrating || roster.status === "loading"}
              >
                {!rosterPending && (
                  <SystemsPane pane={pane} roster={roster.reading} systemSearch={systemSearch} />
                )}
              </Pane>
            }
            end={
              hasSubject ? (
                <Split
                  id="ducts-left-lower"
                  axis="column"
                  sized={{ side: "end", px: 220 }}
                  endSide={{ floor: 140 }}
                  start={
                    <Pane
                      {...region("e-sidebar")}
                      scroll="clip"
                      busy={hydrating || pricing.status === "loading"}
                    >
                      {!pricingPending && <TreePane pane={pane} treeSearch={treeSearch} />}
                    </Pane>
                  }
                  end={design}
                />
              ) : (
                design
              )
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
                    {...region("e-picture")}
                    head={false}
                    body="flush"
                    scroll="clip"
                    busy={pricingPending}
                  >
                    {!pricingPending && (
                      <Suspense fallback={<Loading what="loading 3D duct scene" />}>
                        <NetworkPicture
                          pane={pane}
                          rulingSearch={rulingSearch}
                          picture={(parts) => (
                            <ModelPictureView
                              doc={documentKey}
                              name="Ducts"
                              page={pose.page}
                              onPage={pose.setPage}
                              parts={parts}
                              compareDigests
                              evaluation={network.evaluation ?? ""}
                              current={network.status === "ready"}
                            />
                          )}
                        />
                      </Suspense>
                    )}
                  </Pane>
                }
                end={
                  hasSubject ? (
                    <Pane
                      {...region("e-rules")}
                      scroll="auto"
                      busy={hydrating || pricing.status === "loading"}
                    >
                      {!pricingPending && <RulesBody pane={pane} />}
                    </Pane>
                  ) : (
                    <Pane
                      {...region("e-rules-all")}
                      scroll="auto"
                      busy={hydrating || pricing.status === "loading"}
                    >
                      {!pricingPending && <AllRulesBody pane={pane} />}
                    </Pane>
                  )
                }
              />
            }
            end={
              <Pane
                {...region("e-inbox")}
                scroll="clip"
                busy={hydrating || pricing.status === "loading"}
              >
                {reviewing && (
                  <Scroll className="mb-gutter max-h-1/2 flex-none border-b border-line">
                    <ReviewList
                      work={hvac.work}
                      words={cells}
                      current={(path) => cellOf(path).current}
                      readOnly={hvac.readOnly}
                      onOutcome={hvac.onWorkOutcome}
                    />
                  </Scroll>
                )}
                {!pricingPending && <InboxBody pane={pane} rulingSearch={rulingSearch} />}
              </Pane>
            }
          />
        }
      />
    ),
  };
}
