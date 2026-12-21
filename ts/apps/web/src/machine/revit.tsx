/** Runtime census and repair controls. Open owns document selection and binding. */
import type { Machine, MachineSession } from "@pe/host-contracts/agent";
import { Button, OutcomeLine } from "@pe/ui/write";
import { PidChip, useLifecycle } from "./lifecycle";
import { useDeskDoor } from "#/frame/desk";
import { BootstrapAlignment } from "./bootstrap";
import {
  custodyOf,
  executionRefusal,
  keyOf,
  nameOf,
  phaseOf,
  pidOf,
  processOf,
  PHASE_TONE,
} from "./session";

function SessionHealth({ session, refusal }: { session: MachineSession; refusal: string | null }) {
  const { verbs, strip } = useLifecycle({ session, refusal });
  const row = session.row;
  const phase = phaseOf(row);
  const pid = pidOf(row);
  const execution = executionRefusal(row);
  return (
    <section
      className="flex flex-col gap-1 border-b border-line py-2"
      aria-label={`Revit ${row.year} ${nameOf(row)}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-strong">Revit {row.year}</span>
        <span className="font-mono">{nameOf(row)}</span>
        {pid && <PidChip pid={pid} />}
        <span data-tone={PHASE_TONE[phase]}>{phase}</span>
        <span className="text-ink-2">
          {custodyOf(row)} · {row.shape.payload}
        </span>
        <span className="ml-auto flex gap-1">{verbs}</span>
      </div>
      {row.case === "controlled-active" && row.dialogs && (
        <p data-tone="caution">
          Revit shows a dialog. Respond in that Revit window before running another action.
        </p>
      )}
      {execution && <p className="text-ink-2">{execution}</p>}
      {/* The outcome's row is held at rest, so a landing outcome moves nothing below it. */}
      <div className="min-h-row">{strip}</div>
    </section>
  );
}

export function RevitGroup({
  machine,
  refusal,
  session,
}: {
  machine: Machine;
  refusal: string | null;
  session?: string;
}) {
  const desk = useDeskDoor();
  const sessions = machine.revit.sessions;
  const selected = session ? sessions?.filter((entry) => keyOf(entry) === session) : sessions;
  return (
    <div className="flex flex-col gap-2" aria-label="Revit runtime">
      {machine.host?.payload === "checkout" && (
        <BootstrapAlignment machine={machine} refusal={refusal} />
      )}
      {desk && <Button kind="quiet" label="Show the desk" onPress={() => desk.reveal(session)} />}
      {sessions === null ? (
        machine.legs.sessions?.error ? (
          <OutcomeLine
            kind="error"
            text="Tools couldn’t check for open Revit windows."
            detail={machine.legs.sessions.error}
          />
        ) : (
          <OutcomeLine kind="busy" text="Checking for open Revit windows…" />
        )
      ) : !selected?.length ? (
        <p className="text-ink-2">
          {session
            ? "This Revit window is gone. Choose another from the Desk."
            : "No Revit is running."}
        </p>
      ) : (
        selected.map((entry) => (
          <SessionHealth
            key={`${keyOf(entry)}:${processOf(entry.row)?.processStartUtc ?? "pending"}`}
            session={entry}
            refusal={refusal}
          />
        ))
      )}
    </div>
  );
}
