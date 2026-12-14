import { useState } from "react";
import type { ActionReceipt, Machine } from "@pe/host-contracts/agent";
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
  const [year, setYear] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ActionReceipt | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useBusy(pending, "saving…");
  const install = (selectedYear: string) => {
    if (pending) return;
    setPending(true);
    setError(null);
    void alignRevitBootstrap(selectedYear, GENERATED_FROM)
      .then((res) => {
        setReceipt(res);
        setYear(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setPending(false));
  };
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
            onPress={() => setYear(String(value))}
          >
            Revit {value}
          </Button>
        ))}
      </div>
      {!machine.revit.years?.length && (
        <p className="text-ink-2">No installed Revit year is known.</p>
      )}
      {blocked && <p data-tone="caution">{blocked}</p>}
      <OutcomeDetails detail={sessionsError ?? open?.join("\n")} />
      {year && (
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Confirm bootstrap installation"
        >
          <Button
            label={`Install Revit ${year} add-ins for SDK ${GENERATED_FROM}`}
            refusal={blocked}
            busy={pending}
            onPress={() => install(year)}
          />
          <Button label="Cancel alignment" busy={pending} onPress={() => setYear(null)}>
            Cancel
          </Button>
        </div>
      )}
      {pending && <OutcomeLine kind="busy" text="Installing Revit add-ins…" />}
      {error && (
        <OutcomeLine kind="error" text="The add-in installation request failed." detail={error} />
      )}
      {receipt && (
        <OutcomeLine
          kind={receipt.state === "succeeded" ? "ok" : "refused"}
          text={
            receipt.state === "succeeded"
              ? "Revit add-in installed."
              : "The add-in installation stopped."
          }
          detail={JSON.stringify(receipt, null, 2)}
        />
      )}
    </section>
  );
}
