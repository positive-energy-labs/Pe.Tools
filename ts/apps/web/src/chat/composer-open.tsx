import { useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { Button } from "@pe/kit/lang/button";
import { PopupFrame } from "@pe/kit/lang/list-popup";
import { machineOf } from "#/machine/model";
import { useMachine } from "#/machine/use-machine";
import { PatchBay, useBayReadings } from "#/machine/bay";

export function OpenDocument() {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <span ref={setAnchor}>
        <Button
          kind="quiet"
          label="Open a document"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          Open document
        </Button>
      </span>
      <PopupFrame
        anchor={anchor}
        side="top"
        align="start"
        label="Open a document"
        purpose="workbench"
      >
        {open ? <ComposerBay /> : null}
      </PopupFrame>
    </Popover.Root>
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
