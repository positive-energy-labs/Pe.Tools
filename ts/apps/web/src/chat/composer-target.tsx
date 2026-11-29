// The Revit target: which open documents Pea works on. One mark in the left cluster; its list
// chooses among open documents and its foot opens another document in the patch bay, anchored at
// the same mark. The chosen documents show as chips above the text, not on the mark.
import { useState, type SVGProps } from "react";
import { Popover } from "@base-ui/react/popover";
import { Button } from "@pe/kit/lang/button";
import { ListPopup, PopupFrame } from "@pe/kit/lang/list-popup";
import type { ListReading } from "@pe/kit/lang/collection";
import { machineOf } from "#/machine/model";
import { useMachine } from "#/machine/use-machine";
import { PatchBay, useBayReadings } from "#/machine/bay";
import { OpenControlScope } from "#/machine/context";

type Choice = { key: string; title: string };

export function RevitTarget({
  choices,
  status,
  failure,
  selected,
  open,
  onOpenChange,
  bay,
  onBayChange,
  query,
  onPick,
}: {
  choices: readonly Choice[];
  status: ListReading;
  failure?: string;
  selected: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bay: boolean;
  onBayChange: (open: boolean) => void;
  query?: string;
  onPick: (choice: Choice) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  return (
    <span ref={setAnchor} className="inline-flex">
      <ListPopup<Choice>
        key={query ?? ""}
        anchor="trigger"
        face="icon"
        side="top"
        open={open}
        onOpenChange={onOpenChange}
        initialQuery={query}
        aria-label="Revit document"
        triggerLabel="Choose the Revit document"
        title="Revit document"
        trigger={<RevitMark />}
        status={status}
        failure={failure}
        items={choices}
        keyOf={({ key }) => key}
        labelOf={({ title }) => title}
        selected={selected}
        row={({ title }) => ({ label: title })}
        empty="No open documents"
        onPick={onPick}
        footer={
          <Button
            label="Open a Revit document"
            onClick={() => {
              onOpenChange(false);
              onBayChange(true);
            }}
          >
            Open a document
          </Button>
        }
      />
      <Popover.Root open={bay} onOpenChange={onBayChange}>
        <PopupFrame
          anchor={anchor}
          side="top"
          align="start"
          label="Open a document"
          purpose="workbench"
        >
          {bay ? (
            <OpenControlScope>
              <ComposerBay />
            </OpenControlScope>
          ) : null}
        </PopupFrame>
      </Popover.Root>
    </span>
  );
}

function ComposerBay() {
  const { reading, fixture } = useMachine();
  const machine = machineOf(reading);
  const { rows, threads, loading } = useBayReadings(machine, fixture);
  return (
    <div
      className="flex h-[28rem] w-full flex-col p-(--gutter)"
      data-testid="composer-bay"
      aria-busy={reading.state !== "ready" && reading.state !== "failed"}
    >
      <PatchBay
        machine={machine}
        loading={loading || (machine === null && reading.state === "loading")}
        refusal={
          reading.state === "ready"
            ? null
            : "The list of Revit documents may be out of date. Changes are unavailable."
        }
        rows={rows}
        threads={threads}
        fixture={fixture}
        layout="row"
      />
    </div>
  );
}

export function RevitMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="2 2 20 20" fill="currentColor" aria-hidden="true" {...props}>
      <path
        fillRule="evenodd"
        d="M4 2h16a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm4 4v12h2.6v-4.4h1.7l2.9 4.4h3l-3.3-4.8A3.9 3.9 0 0 0 13.2 6Zm2.6 2.2h2.5a1.6 1.6 0 0 1 0 3.2h-2.5Z"
      />
    </svg>
  );
}
