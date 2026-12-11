import { lazy, Suspense, useMemo, type ComponentProps } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { cellPatches } from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { fanWriteScopeMessage, fansDocumentSchema } from "@pe/fans-contract/fans";
import { FAN_DETAIL_LIMIT } from "@pe/fans-contract/fans-read";
import { fanEditPatches, type FansCalcEdits } from "@pe/fans-contract/product";
import { useDuctAttention } from "@pe/ducts-web/attention";
import { describeInputHistory } from "@pe/ducts-web/calc/input-history.neutral";
import { stableFanKey } from "@pe/ducts-web/calc/model";
import { presentLosses } from "@pe/ducts-web/reviews";
import { fansCalc } from "@pe/fans-web/calc";
import { calc as calcRead, roster as rosterReadOf, type FansCalcData } from "@pe/fans-web/context";
import { LedgerBody, RosterBody } from "@pe/fans-web/mount";
import { Loading, Pane, Split } from "@pe/ui/pane";
import { ReviewedCommandButton } from "#/work/command-button";
import { RecordedPoints } from "#/work/history-rail";
import { toReadingState, useRead } from "#/work/use-read";
import {
  PaneScope,
  RouteWorkBoundary,
  parseListSearch,
  parseSort,
  useRouteWork,
  type RouteWorkNav,
} from "#/work/route-work";
import { ModelPictureView } from "#/work/picture";
import { Sheet } from "#/work/sheet";
import { useSubjectParam } from "#/work/subject-param";
import { WorkRoute } from "#/work/work-route";

const FanPicture = lazy(() =>
  import("@pe/fans-web/picture").then((module) => ({ default: module.FanPicture })),
);

export const Route = createFileRoute("/fans")({
  component: FansRoute,
});

export function FansRoute() {
  return <RouteWorkBoundary path="/fans">{(nav) => <FansScreen nav={nav} />}</RouteWorkBoundary>;
}

function FansScreen({ nav }: { nav: RouteWorkNav }) {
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
  const hvac = useRouteWork({
    route: "fans",
    peerRoute: "duct-systems",
    schema: fansDocumentSchema,
    restoreLabel: "Restore recorded Fans Work",
    nav,
    describeEdit: (history) => describeInputHistory(history as never),
  });

  const rosterArgs = useMemo(() => ({ fan: [] as string[] }), []);
  const calcArgs = useMemo(
    () => ({
      fan: fanSubject.value.kind === "all" ? ("all" as const) : [...fanSubject.value.ids],
    }),
    [fanSubject.value],
  );

  const rosterRead = useRead<FansCalcData>(rosterReadOf, target || fixture ? rosterArgs : null, {
    target,
    fixture,
  });
  const calc = useRead<FansCalcData>(calcRead, target || fixture ? calcArgs : null, {
    target,
    fixture,
  });
  const rosterReading = toReadingState(rosterRead);
  const calcReading = toReadingState(calc);

  // The one Write to Revit (it was also a second, unread handle on the draw context): press stages
  // the write scope when one fan is in scope, then plans `sheet.apply`.
  const writeVerb = {
    name: "--pe.fans.write",
    command: handle("sheet.apply"),
    label: "Write to Revit",
    target,
    work: hvac.work,
    refusal: hvac.writeRefusal,
    prepare: async () => {
      if (hvac.work.doc?.writeIntent.edit?.value?.walk) return {};
      const rows = calc.data?.rows ?? rosterRead.data?.rows ?? [];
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
      return { work: { key: hvac.work.key, revision: outcome.revision } };
    },
    present: (result) =>
      presentLosses(result as never, {
        page: { stage: "calc" },
        readings: {
          calcSnapshot: { value: calc.data?.calcSnapshot as never },
          fansWork: { value: hvac.work.doc as never },
        },
      }),
    onDone: () => {
      calc.refresh();
      rosterRead.refresh();
    },
  } satisfies ComponentProps<typeof ReviewedCommandButton>;

  const rosterSearch = useMemo(() => parseListSearch(params.get("rosterSearch")), [params]);
  const rosterSort = parseSort(params.get("rosterSort"));
  const attention = useDuctAttention(calc.data?.calcSnapshot, hvac.pose.selectedIds);
  const onEdit = (edits: FansCalcEdits, history?: unknown) =>
    hvac.patchWork(fanEditPatches(edits), history);

  return (
    <WorkRoute
      route="fans"
      documentKey={documentKey}
      revision={hvac.work.revision}
      status={hvac.statusOf(calc, "Loading Fans…")}
      verbs={[<ReviewedCommandButton key="losses" {...writeVerb} />]}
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
      <Split
        id="fans-outer"
        axis="row"
        sized={{ side: "start", px: 420 }}
        startSide={{ floor: 280 }}
        start={
          <Split
            id="fans-left"
            axis="column"
            sized={{ side: "end", px: 360 }}
            startSide={{ floor: 160 }}
            endSide={{ floor: 180 }}
            start={
              <Pane
                id="calc-roster"
                title="Fans"
                help="Open fan ports"
                scroll="auto"
                busy={rosterRead.status === "loading"}
              >
                <PaneScope
                  route="fans"
                  documentKey={documentKey}
                  value={rosterReading}
                  attention={attention}
                >
                  <RosterBody
                    roster={rosterReading}
                    calc={calcReading}
                    target={target}
                    fan={fanSubject.value}
                    rosterSearch={rosterSearch}
                    rosterSort={rosterSort}
                    onQuery={(nextSearch, nextSort) =>
                      hvac.onQuery({ rosterSearch: nextSearch, rosterSort: nextSort })
                    }
                    onSelect={hvac.select}
                  />
                </PaneScope>
              </Pane>
            }
            end={
              <Pane
                id="calc-inputs"
                title="Inputs"
                help="Edit fan inputs"
                scroll="auto"
                busy={calc.status === "loading"}
              >
                <PaneScope
                  route="fans"
                  documentKey={documentKey}
                  value={calcReading}
                  attention={attention}
                >
                  <Sheet
                    slot={fansCalc}
                    work={hvac.work}
                    read={calc.data}
                    rows={fanSubject.ids}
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
        end={
          <Split
            id="fans-right"
            axis="column"
            sized={{ side: "start", px: 360 }}
            startSide={{ floor: 200 }}
            start={
              <PaneScope
                route="fans"
                documentKey={documentKey}
                value={calcReading}
                attention={attention}
              >
                <Suspense fallback={<Loading what="loading 3D fan scene" />}>
                  <FanPicture
                    calc={calcReading}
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
                        evaluation={calc.evaluation ?? ""}
                        current={calc.status === "ready"}
                      />
                    )}
                  />
                </Suspense>
              </PaneScope>
            }
            end={
              <Pane
                id="calc-ledger"
                title="Ledger"
                help="Inspect ESP and provenance"
                scroll="auto"
                busy={calc.status === "loading"}
              >
                <PaneScope
                  route="fans"
                  documentKey={documentKey}
                  value={calcReading}
                  attention={attention}
                >
                  <LedgerBody
                    calc={calcReading}
                    target={target}
                    selected={hvac.pose.selectedIds}
                    onSelect={hvac.select}
                    onEdit={onEdit}
                  />
                </PaneScope>
              </Pane>
            }
          />
        }
      />
    </WorkRoute>
  );
}
