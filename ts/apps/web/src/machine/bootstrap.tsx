import { useState, type ComponentProps } from "react";
import type { Machine } from "@pe/host-contracts/agent";
import { GENERATED_FROM } from "@pe/host-contracts/pe-revit-contract";
import { bootstrapBlockers } from "@pe/host-contracts/pe-api";
import { useBusy } from "@pe/ui/pane";
import { Button, OutcomeDetails, OutcomeLine } from "@pe/ui/write";
import { alignRevitBootstrap } from "#/host/machine";

export function BootstrapAlignment({
  machine,
  refusal,
}: {
  machine: Machine;
  refusal: string | null;
}) {
  const [year, setYear] = useState<number | null>(null);
  const [outcome, setOutcome] = useState<ComponentProps<typeof OutcomeLine> | null>(null);
  const pending = outcome?.kind === "busy";
  useBusy(pending, "saving…");
  const open = machine.revit.sessions
    ? bootstrapBlockers(machine.revit.sessions.map((session) => session.row))
    : undefined;
  const sessionsError = machine.legs.sessions?.error;
  const blocked =
    refusal ??
    (sessionsError || open === undefined
      ? "Tools can’t confirm which Revit windows are open."
      : open.length
        ? "Close every Revit window before installing the add-ins."
        : null);
  const installRefusal =
    blocked ??
    (year !== null && !machine.revit.years?.includes(year)
      ? `Revit ${year} is no longer listed. Choose an installed year.`
      : null);
  const install = async () => {
    if (pending || year === null || installRefusal) return;
    setOutcome({ kind: "busy", text: "Installing Revit add-ins…" });
    try {
      const receipt = await alignRevitBootstrap(String(year), GENERATED_FROM);
      const installed = receipt.state === "succeeded";
      setOutcome({
        kind: installed ? "ok" : "refused",
        text: installed ? "Revit add-in installed." : "The add-in installation stopped.",
        detail: JSON.stringify(receipt, null, 2),
      });
      setYear(null);
    } catch (error) {
      setOutcome({
        kind: "error",
        text: "The add-in installation request failed.",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  };
  return (
    <section
      id="align-addins"
      aria-label="Align Revit add-ins with this build"
      className="flex flex-col gap-1 border-b border-line py-2"
    >
      <span className="font-strong">Align Revit add-ins with this build</span>
      <p className="text-ink-2">
        Installs add-ins from SDK <span className="font-mono">{GENERATED_FROM}</span> for the
        selected Revit year. Close all Revit windows before installing.
      </p>
      <div className="flex flex-wrap gap-2">
        {machine.revit.years?.map((value) => (
          <Button
            key={value}
            label={`Align Revit ${value} add-ins with this build`}
            refusal={blocked}
            busy={pending}
            onPress={() => setYear(value)}
          >
            Revit {value}
          </Button>
        ))}
      </div>
      {!machine.revit.years?.length && (
        <p className="text-ink-2">No installed Revit year is known.</p>
      )}
      {installRefusal && <p data-tone="caution">{installRefusal}</p>}
      <OutcomeDetails detail={sessionsError ?? open?.join("\n")} />
      {year !== null && (
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Confirm bootstrap installation"
        >
          <Button
            label={`Install Revit ${year} add-ins for SDK ${GENERATED_FROM}`}
            refusal={installRefusal}
            busy={pending}
            onPress={install}
          />
          <Button label="Cancel alignment" busy={pending} onPress={() => setYear(null)}>
            Cancel
          </Button>
        </div>
      )}
      {outcome && <OutcomeLine {...outcome} />}
    </section>
  );
}
