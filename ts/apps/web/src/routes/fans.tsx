import { lazy, Suspense, useMemo, type ComponentProps } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { cellPatches, routeAddress } from "@pe/host-contracts/agent";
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
import { toReadingState, useDisplayedRead, useRead } from "#/work/use-read";
import { ModelPictureView } from "#/work/picture";
import { Sheet } from "#/work/sheet";
import {
  WorkRoute,
  openSet,
  picturePose,
  type WorkSurface,
  type WorkView,
} from "#/work/work-route";

const FanPicture = lazy(() =>
  import("@pe/fans-web/picture").then((module) => ({ default: module.FanPicture })),
);

export const Route = createFileRoute("/fans")({
  component: FansRoute,
});

export function FansRoute() {
  return (
    <WorkRoute
      route="fans"
      work={{
        schema: fansDocumentSchema,
        restoreLabel: "Restore recorded Fans Work",
        describeEdit: (history) => describeInputHistory(history as never),
      }}
      screen={useFansScreen}
    />
  );
}

function useFansScreen(hvac: WorkSurface<"fans", typeof fansDocumentSchema>): WorkView {
  const {
    page,
    patch,
    selected,
    select,
    search,
    document: documentKey,
    target,
    fixture,
  } = hvac.place;
  const fanSubject = useMemo(
    () => openSet(page.fan, (fan) => patch({ fan }), { max: FAN_DETAIL_LIMIT }),
    [page.fan, patch],
  );
  const pose = picturePose(
    page,
    selected,
    (change) => patch(routeAddress("fans").schema.partial().parse(change)),
    select,
  );
  const onSelect = (id: string) => void select(id ? [id] : []);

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
        hvac.say(outcome.error);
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

  const attention = useDuctAttention(calc.data?.calcSnapshot, selected);
  const displayed = useDisplayedRead(calc);
  const onEdit = (edits: FansCalcEdits, history?: unknown) =>
    hvac.patchWork(fanEditPatches(edits), history);

  return {
    ...displayed,
    status: hvac.statusOf(calc, "Loading Fans…"),
    verbs: [<ReviewedCommandButton key="losses" {...writeVerb} />],
    subject: fanSubject.door,
    attention,
    panes: (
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
                {/* The body draws once its first read answers, so arriving data moves nothing. */}
                {rosterReading.state === "reading" ? null : (
                  <>
                    <RosterBody
                      roster={rosterReading}
                      calc={calcReading}
                      target={target}
                      fan={fanSubject.value}
                      rosterSearch={page.rosterSearch}
                      rosterSort={page.rosterSort}
                      onQuery={(nextSearch, nextSort) =>
                        void patch({ rosterSearch: nextSearch, rosterSort: nextSort })
                      }
                      onSelect={onSelect}
                    />
                  </>
                )}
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
                {/* The body draws once its first read answers, so arriving data moves nothing. */}
                {calcReading.state === "reading" ? null : (
                  <>
                    <Sheet
                      slot={fansCalc}
                      work={hvac.work}
                      read={calc.data}
                      rows={fanSubject.ids}
                      search={search}
                      readOnly={hvac.readOnly}
                      onWorkOutcome={hvac.onWorkOutcome}
                    />
                  </>
                )}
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
              calcReading.state === "reading" ? null : (
                <>
                  <Suspense fallback={<Loading what="loading 3D fan scene" />}>
                    <FanPicture
                      calc={calcReading}
                      target={target}
                      fan={fanSubject.value}
                      pose={pose.page}
                      onPose={pose.setPage}
                      selected={selected}
                      onSelect={onSelect}
                      picture={(parts) => (
                        <ModelPictureView
                          doc={documentKey}
                          name="Fans"
                          page={pose.page}
                          onPage={pose.setPage}
                          parts={parts}
                          compareDigests
                          evaluation={calc.evaluation ?? ""}
                          current={calc.status === "ready"}
                        />
                      )}
                    />
                  </Suspense>
                </>
              )
            }
            end={
              <Pane
                id="calc-ledger"
                title="Ledger"
                help="Inspect ESP and provenance"
                scroll="auto"
                busy={calc.status === "loading"}
              >
                {/* The body draws once its first read answers, so arriving data moves nothing. */}
                {calcReading.state === "reading" ? null : (
                  <>
                    <LedgerBody
                      calc={calcReading}
                      target={target}
                      selected={selected}
                      onSelect={onSelect}
                      onEdit={onEdit}
                    />
                  </>
                )}
              </Pane>
            }
          />
        }
      />
    ),
  };
}
