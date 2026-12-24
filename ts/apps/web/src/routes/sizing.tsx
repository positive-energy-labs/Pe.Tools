import { useMemo } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { routeAddress } from "@pe/host-contracts/agent";
import { CHOICE_CELLS, product, sizingWork } from "@pe/sizing-contract/product";
import { SizingUnitPane, SizingUnits, SizingWrite, type SizingDoor } from "@pe/sizing-web/screen";
import { Pane, Split } from "@pe/ui/pane";
import { Empty, OutcomeLine } from "@pe/ui/write";
import { cellProps } from "#/work/cell-handle";
import { said } from "#/work/command-button";
import { outcomeOf, submitCommand } from "#/work/use-command";
import { useDisplayedRead, useRead } from "#/work/use-read";
import { openSet, WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

const { core: units } = product.routes.sizing;

export const Route = createFileRoute("/sizing")({ component: SizingRoute });

function SizingRoute() {
  return (
    <WorkRoute
      route="sizing"
      work={{ schema: sizingWork.schema, restoreLabel: "Restore recorded Sizing Work" }}
      screen={useSizingScreen}
    />
  );
}

function useSizingScreen(s: WorkSurface<"sizing", typeof sizingWork.schema>): WorkView {
  const { work, readOnly } = s;
  const { page, patch, target } = s.place;
  const { unit: opened } = page;
  const subject = useMemo(
    () => openSet(opened, (next) => patch({ unit: next }), { multiple: false }),
    [opened, patch],
  );
  const core = useRead<z.output<typeof units.output>["value"]>(units, target ? {} : null, {
    target,
  });
  const sizing = core.data;
  const unit = sizing?.units.find((row) => row.subject === subject.ids[0]);
  const door: SizingDoor = {
    target,
    refusal: readOnly,
    settingsHref: routeAddress("settings").link({}),
    cell: (cell, id) => cellProps(s.cellAt([cell, id]), z.unknown()),
    record: async (key, input) => {
      if (!target || !work.key) return { kind: "refused", text: "Open a model first." };
      const id = crypto.randomUUID();
      const staged = key !== "decisions.record" && {
        work: { key: work.key, revision: work.revision },
      };
      const outcome = await submitCommand({ id, key, target, input: { ...input, ...staged } }).then(
        (row) => said(outcomeOf(row, id)),
        (error: Error) => ({ kind: "error" as const, text: error.message }),
      );
      const recorded =
        key === "sizing.match" ? ["match"] : key === "sizing.select" ? CHOICE_CELLS : [];
      if (outcome?.kind !== "ok" || !("unit" in input)) return outcome;
      const held = work.doc as Record<string, Record<string, { edit?: unknown }>> | undefined;
      const left = recorded.filter((cell) => held?.[cell]?.[input.unit]?.edit != null);
      if (left.length)
        await work.edit(
          left.map((cell) => ({
            target: { at: "cell", product: "sizing", cell, subject: input.unit },
            clear: true,
          })),
          "Clear what was recorded",
        );
      return outcome;
    },
  };
  return {
    ...useDisplayedRead(core),
    status: s.statusOf(core, "Reading equipment…"),
    subject: subject.door,
    panes: (
      <Split
        id="sizing-split"
        axis="row"
        sized={{ side: "end", px: 640 }}
        startSide={{ floor: 420 }}
        endSide={{ floor: 420 }}
        start={
          <Pane
            id="units"
            title="Units"
            help="Match report systems to units and see what is short"
            busy={core.status === "loading"}
          >
            {core.error && <OutcomeLine kind="refused" text={core.error} />}
            {sizing && (
              <SizingUnits
                sizing={sizing}
                door={door}
                open={unit?.subject ?? null}
                onOpen={(id) => subject.door.select([id])}
              />
            )}
          </Pane>
        }
        end={
          <Split
            id="sizing-unit-split"
            axis="column"
            sized={{ side: "end", px: 200 }}
            startSide={{ floor: 240 }}
            endSide={{ floor: 80 }}
            start={
              <Pane
                id="unit"
                title="Unit"
                help="Compare one unit with its loads and record a choice"
                scroll="auto"
              >
                {sizing && unit ? (
                  <SizingUnitPane key={unit.subject} unit={unit} sizing={sizing} door={door} />
                ) : (
                  <Empty story="scope" exit="Choose one in Units">
                    No unit is open
                  </Empty>
                )}
              </Pane>
            }
            end={
              <Pane
                id="write"
                title="Write"
                help="Where recorded values would be written"
                scroll="auto"
              >
                {sizing && <SizingWrite sizing={sizing} door={door} />}
              </Pane>
            }
          />
        }
      />
    ),
  };
}
