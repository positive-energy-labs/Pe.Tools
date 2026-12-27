import { useMemo } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Schema } from "effect";
import { z } from "zod";
import { handle } from "@pe/host-contracts/agent/handle";
import { importedLoadReportSchema } from "@pe/loads-contract/imported-report";
import { product, roomsWork } from "@pe/rooms-contract/product";
import { roomsSheetSlot } from "@pe/rooms-contract/slots";
import { RoomsHouse } from "@pe/rooms-web/house";
import { RoomsScreen } from "@pe/rooms-web/screen";
import { Pane, Split } from "@pe/ui/pane";
import { OutcomeLine } from "@pe/ui/write";
import { workCellAt } from "#/work/cell-handle";
import { readOp } from "#/frame/host-call";
import { ReviewedCommandButton, said } from "#/work/command-button";
import { outcomeOf, submitCommand } from "#/work/use-command";
import { useDisplayedRead, useRead } from "#/work/use-read";
import { PlanPictureView } from "#/work/picture";
import { Sheet } from "#/work/sheet";
import { WorkRoute, openSet, type WorkSurface, type WorkView } from "#/work/work-route";

const { core: regions, reads } = product.routes.rooms;
const loadReport = Schema.decodeUnknownPromise(importedLoadReportSchema);

export const Route = createFileRoute("/rooms")({ component: RoomsRoute });

function RoomsRoute() {
  return (
    <WorkRoute
      route="rooms"
      work={{ schema: roomsWork.schema, restoreLabel: "Restore recorded Rooms Work" }}
      screen={useRoomsScreen}
    />
  );
}

function useRoomsScreen(s: WorkSurface<"rooms", typeof roomsWork.schema>): WorkView {
  const { work, readOnly, say } = s;
  const { page, patch, search, target, selected, select } = s.place;
  const { view, room } = page;
  const subject = useMemo(() => openSet(room, (next) => patch({ room: next })), [room, patch]);
  const selectedPlan = useMemo(() => new Set(selected), [selected]);
  const picked = useMemo(() => new Set<string>(subject.ids), [subject.ids]);
  const options = { target };
  const core = useRead<z.output<typeof regions.output>["value"]>(
    regions,
    target ? regions.args({ view, room }) : null,
    options,
  );
  const plans = useRead<z.output<typeof reads.plans.output>["value"]>(
    reads.plans,
    target ? {} : null,
    options,
  );
  const image = useRead<z.output<typeof reads.planImage.output>["value"]>(
    reads.planImage,
    target && view ? { view } : null,
    options,
  );
  const house = useRead<z.output<typeof reads.house.output>["value"]>(
    reads.house,
    target ? {} : null,
    options,
  );
  const changes = useRead<z.output<typeof reads.reportChanges.output>["value"]>(
    reads.reportChanges,
    target ? {} : null,
    options,
  );
  const loads = useRead<z.output<typeof reads.loads.output>["value"]>(
    reads.loads,
    target ? {} : null,
    options,
  );
  const status = s.statusOf(core, "Loading Rooms…");

  return {
    ...useDisplayedRead(core),
    status: {
      ...status,
      says: status.says ?? (core.status === "loading" && core.data ? "Refreshing Rooms…" : null),
    },
    subject: subject.door,
    verbs: [
      <ReviewedCommandButton
        key="sheet"
        name="--pe.rooms.write"
        command={handle("sheet.apply")}
        label="Write to Revit"
        refusal={s.writeRefusal}
        target={target}
        work={work}
      />,
    ],
    panes: (
      <RoomsScreen
        place={s.place}
        subject={subject}
        regions={core.data}
        plans={plans}
        raster={image.data?.raster ?? null}
        work={work}
        readOnly={readOnly}
        say={say}
        clearMissing={(path, label) =>
          void workCellAt(work, path, {
            readOnly,
            onOutcome: (outcome) => {
              if (!outcome.ok) say(outcome.error);
            },
          }).clear({ label })
        }
        Command={ReviewedCommandButton}
        commandGroupClassName="grid grid-cols-[auto_1fr] items-center gap-1"
      >
        {(roster, plan) => (
          <Split
            id="rooms-house-split"
            axis="column"
            sized={{ side: "end", px: 380 }}
            startSide={{ floor: 240 }}
            endSide={{ floor: 200 }}
            start={
              <Split
                id="rooms-split"
                axis="row"
                sized={{ side: "start", px: 520 }}
                startSide={{ floor: 320 }}
                endSide={{ floor: 320 }}
                start={
                  <Split
                    id="rooms-left-split"
                    axis="column"
                    sized={{ side: "end", px: 320 }}
                    startSide={{ floor: 160 }}
                    endSide={{ floor: 160 }}
                    start={
                      <Pane
                        id="roster"
                        title="Rooms"
                        help="Choose a plan and its rooms"
                        scroll="auto"
                        busy={core.status === "loading"}
                      >
                        {roster}
                      </Pane>
                    }
                    end={
                      <Pane
                        id="fields"
                        title="Fields"
                        help="State each room's fields"
                        scroll="auto"
                      >
                        <Sheet
                          slot={roomsSheetSlot}
                          work={work}
                          read={core.data}
                          search={search}
                          readOnly={readOnly}
                          onWorkOutcome={s.onWorkOutcome}
                        />
                      </Pane>
                    }
                  />
                }
                end={
                  <PlanPictureView
                    plan={plan}
                    name="Rooms"
                    viewport={page.viewport}
                    onViewport={(viewport) => void patch({ viewport })}
                    selected={selectedPlan}
                    onSelect={(id) => {
                      void select([id]);
                      subject.door.select([id]);
                    }}
                  />
                }
              />
            }
            end={
              <Pane
                id="house"
                title="House"
                help="Match every room to a load report and accept its airflow"
                busy={house.status === "loading"}
              >
                {[house, changes, loads].map(
                  ({ error }, index) =>
                    error && <OutcomeLine key={index} kind="refused" text={error} />,
                )}
                {house.data && (
                  <RoomsHouse
                    house={house.data}
                    changes={changes.data}
                    loads={loads.data}
                    target={target}
                    picked={picked}
                    onPick={({ view: next, subject: id }) =>
                      void patch({ view: next, room: { kind: "ids", ids: [id] } })
                    }
                    readReport={(path) =>
                      readOp("loads.report", { path }, null, null).then(loadReport)
                    }
                    decide={(key, input) => {
                      const id = crypto.randomUUID();
                      return submitCommand({ id, key, target: target!, input }).then(
                        (row) => said(outcomeOf(row, id)),
                        (error: Error) => ({ kind: "error", text: error.message }),
                      );
                    }}
                    refusal={readOnly}
                  />
                )}
              </Pane>
            }
          />
        )}
      </RoomsScreen>
    ),
  };
}
