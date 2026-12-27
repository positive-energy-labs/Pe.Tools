import { lazy, Suspense, useMemo, useState, type ComponentProps } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { cellPatches, type CellWrite, type Consumed } from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { routeDeclarations } from "@pe/host-contracts/agent/route-manifest";
import { fanWriteScopeMessage, fansDocumentSchema } from "@pe/ducts-contract/fans/fans";
import { FAN_DETAIL_LIMIT } from "@pe/ducts-contract/product/fans";
import { useDuctAttention } from "@pe/ducts-web/attention";
import { stableFanKey } from "@pe/ducts-web/calc/model";
import { writtenFanValuesSchema } from "@pe/ducts-contract/fans/put-back";
import { putBackOutcome } from "@pe/ducts-web/fans/put-back";
import { presentLosses, revitWarnings, withWarnings } from "@pe/ducts-web/reviews";
import { fansCalc } from "@pe/ducts-web/fans/calc";
import { fanCells } from "@pe/ducts-web/fans/cell-names";
import {
  calc as calcRead,
  roster as rosterReadOf,
  type FansCalcData,
} from "@pe/ducts-web/fans/context";
import { LedgerBody, RosterBody } from "@pe/ducts-web/fans/mount";
import { Loading, Pane, Split } from "@pe/ui/pane";
import { PutBack } from "@pe/web-kernel/put-back";
import { ReviewedCommandButton } from "#/work/command-button";
import { cellWords } from "#/work/cell-words";
import { ReviewList, unreviewedNote } from "#/work/review-list";
import { useCommand } from "#/work/use-command";
import { useDisplayedRead, useRead } from "#/work/use-read";
import { ModelPictureView } from "#/work/picture";
import { Sheet } from "#/work/sheet";
import { recordDecision } from "#/work/recorded-decisions";
import {
  WorkRoute,
  openSet,
  picturePose,
  type WorkSurface,
  type WorkView,
} from "#/work/work-route";

const FanPicture = lazy(() =>
  import("@pe/ducts-web/fans/picture").then((module) => ({ default: module.FanPicture })),
);
const words = routeDeclarations.fans.manifest.panes;
const region = (id: keyof typeof words) => ({
  id,
  title: words[id].title,
  help: words[id].purpose,
});

export const Route = createFileRoute("/fans")({
  component: FansRoute,
});

function FansRoute() {
  return (
    <WorkRoute
      route="fans"
      work={{
        schema: fansDocumentSchema,
        restoreLabel: "Restore recorded Fans Work",
      }}
      screen={useFansScreen}
    />
  );
}

function useFansScreen(hvac: WorkSurface<"fans", typeof fansDocumentSchema>): WorkView {
  const { page, patch, selected, select, search, document: documentKey, target } = hvac.place;
  const fanSubject = useMemo(
    () => openSet(page.fan, (fan) => patch({ fan }), { max: FAN_DETAIL_LIMIT }),
    [page.fan, patch],
  );
  const pose = picturePose(page, selected, patch, select);
  const onSelect = (id: string) => void select(id ? [id] : []);

  const rosterArgs = useMemo(() => ({ fan: [] as string[] }), []);
  const calcArgs = useMemo(
    () => ({
      fan: fanSubject.value.kind === "all" ? ("all" as const) : [...fanSubject.value.ids],
    }),
    [fanSubject.value],
  );

  const rosterRead = useRead<FansCalcData>(rosterReadOf, target ? rosterArgs : null, {
    target,
  });
  const calc = useRead<FansCalcData>(calcRead, target ? calcArgs : null, {
    target,
  });

  const [warned, setWarned] = useState<string | null>(null);
  const opened = calc.data?.calcSnapshot;
  const cells = useMemo(
    () => fanCells(calc.data, rosterRead.data?.rows),
    [calc.data, rosterRead.data?.rows],
  );
  const words = useMemo(() => cellWords("fans", cells.nameOf), [cells]);
  const openSnapshot = opened && "nodes" in opened ? opened : undefined;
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
    onDone: (outcome) => setWarned(outcome.kind === "done" ? revitWarnings(outcome.result) : null),
    present: (result) => {
      const { sentence, rows } = presentLosses(result as never, {
        page: { stage: "calc" },
        readings: {
          calcSnapshot: { value: openSnapshot as never },
          fansWork: { value: hvac.work.doc as never },
        },
      });
      const waiting = unreviewedNote(hvac.work.doc);
      const { consumed } = result.seal.work as { consumed: readonly Consumed[] };
      const planned = consumed.find(
        (item) => item.kind === "work" && item.probe.handle.key.route === "duct-systems",
      );
      const ducts = unreviewedNote(planned?.expected, " on the Ducts page; review them there");
      return { sentence: [waiting, ducts, sentence].filter(Boolean).join(" "), rows };
    },
  } satisfies ComponentProps<typeof ReviewedCommandButton>;

  const command = useCommand();
  const putBack = target && !hvac.readOnly && (
    <PutBack
      key="put-back"
      empty="This computer has no written fan values to put back."
      reach={({ wrote }) =>
        wrote.scope === "type" ? "On the type: changes every fan of this type." : null
      }
      list={async () => {
        const outcome = await command.run(handle("fans.written"), target);
        if (outcome.kind !== "done")
          throw Error(outcome.kind === "failed" ? outcome.error : "This tab stopped waiting");
        return writtenFanValuesSchema.parse(outcome.result).values;
      }}
      putBack={async ({ receipt, value }) => {
        const { uniqueId, parameterId } = value.wrote;
        const patches = cellPatches([], "putBack", (hvac.work.doc?.putBack ?? {}) as never, {
          kind: "set",
          rung: { value: { values: [{ receipt, uniqueId, parameterId }] } },
        });
        const staged = await hvac.work.apply(patches, { label: "Put back" });
        if (!staged.ok) return { kind: "error", text: staged.error };
        const planned = await command.plan(handle("fans.put-back"), target, {
          work: { key: hvac.work.key, revision: staged.revision },
        });
        const outcome = planned.kind === "done" ? await command.apply() : planned;
        if (outcome.kind === "failed") return { kind: "error", text: outcome.error };
        if (outcome.kind === "detached")
          return { kind: "advisory", text: "Still running. Open this list again to check." };
        const told = putBackOutcome(value, outcome.result);
        return {
          ...told,
          text: [told.text, revitWarnings(outcome.result)].filter(Boolean).join(" "),
        };
      }}
    />
  );

  const attention = useDuctAttention(calc.data?.calcSnapshot, selected);
  const displayed = useDisplayedRead(calc);
  const onEdit = async (writes: readonly CellWrite[], label?: string) => {
    const first = writes[0]?.target;
    const path = first && "cell" in first ? [first.cell, first.subject ?? ""] : [];
    const more = writes.length > 1 ? ` and ${writes.length - 1} more` : "";
    const outcome = await hvac.work.edit(writes, label ?? `${words.label(path)}${more}`);
    hvac.onWorkOutcome(outcome);
    return outcome.ok ? null : { message: outcome.cells?.[0]?.reason ?? outcome.error };
  };

  return {
    ...displayed,
    words,
    status: withWarnings(
      hvac.statusOf(calc, "Loading Fans…"),
      warned ?? calc.data?.rulings.note ?? null,
    ),
    verbs: [<ReviewedCommandButton key="losses" {...writeVerb} />, ...(putBack ? [putBack] : [])],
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
              <Pane {...region("calc-roster")} scroll="auto" busy={rosterRead.status === "loading"}>
                {rosterRead.reading.state !== "reading" && (
                  <RosterBody
                    roster={rosterRead.reading}
                    calc={calc.reading}
                    target={target}
                    fan={fanSubject.value}
                    rosterSearch={page.rosterSearch}
                    rosterSort={page.rosterSort}
                    onQuery={(nextSearch, nextSort) =>
                      void patch({ rosterSearch: nextSearch, rosterSort: nextSort })
                    }
                    onSelect={onSelect}
                  />
                )}
              </Pane>
            }
            end={
              <Pane {...region("calc-inputs")} scroll="auto" busy={calc.status === "loading"}>
                <ReviewList
                  work={hvac.work}
                  words={words}
                  current={cells.current}
                  readOnly={hvac.readOnly}
                  onOutcome={hvac.onWorkOutcome}
                />
                {calc.reading.state !== "reading" && (
                  <Sheet
                    slot={fansCalc}
                    work={hvac.work}
                    read={calc.data}
                    search={search}
                    readOnly={hvac.readOnly}
                    onWorkOutcome={hvac.onWorkOutcome}
                  />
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
              calc.reading.state !== "reading" && (
                <Suspense fallback={<Loading what="loading 3D fan scene" />}>
                  <FanPicture
                    calc={calc.reading}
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
              )
            }
            end={
              <Pane {...region("calc-ledger")} scroll="auto" busy={calc.status === "loading"}>
                {calc.reading.state !== "reading" && (
                  <LedgerBody
                    calc={calc.reading}
                    target={target}
                    selected={selected}
                    onSelect={onSelect}
                    onEdit={onEdit}
                    onRecord={recordDecision(target)}
                  />
                )}
              </Pane>
            }
          />
        }
      />
    ),
  };
}
