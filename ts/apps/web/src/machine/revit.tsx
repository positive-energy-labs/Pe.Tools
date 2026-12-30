import {
  dialogWords,
  type DiscoveryMachine,
  type DiscoverySession,
} from "@pe/host-contracts/agent";
import { Button, OutcomeLine } from "@pe/ui/write";
import { useOpenOwner } from "./context";
import { LastNotice, PidChip, useLifecycle } from "./lifecycle";
import { SyncDocuments } from "./sync";
import { useDeskDoor } from "#/frame/desk";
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

export const sessionKey = (session: DiscoverySession) =>
  `${keyOf(session)}:${processOf(session.row)?.processStartUtc ?? "pending"}`;

export const sessionRow = (session: DiscoverySession) =>
  session.attachment?.session ?? keyOf(session);

export function SessionHealth({
  session,
  refusal,
  desk,
}: {
  session: DiscoverySession;
  refusal: string | null;
  desk?: boolean;
}) {
  const { verbs, strip } = useLifecycle({ session, refusal });
  const row = session.row;
  const phase = phaseOf(row);
  const pid = pidOf(row);
  const custody = custodyOf(row);
  const execution = executionRefusal(row);
  return (
    <section
      data-desk-revit={desk ? "" : undefined}
      data-row={desk ? sessionRow(session) : undefined}
      className="flex flex-col gap-1 border-b border-line py-2"
      aria-label={`Revit ${row.revitMajorYear} ${nameOf(row)}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-strong">Revit {row.revitMajorYear}</span>
        <span className="font-mono wrap-anywhere">{nameOf(row)}</span>
        {pid && <PidChip pid={pid} />}
        <span data-tone={PHASE_TONE[phase]}>{phase}</span>
        <span className="text-ink-2">
          {custody === "observed" ? "User managed" : "Managed by Pe.Tools"}
          {row.shape === "isolated"
            ? " · background"
            : row.shape === "userWithAddins"
              ? " · add-ins on"
              : ""}
        </span>
        <span data-desk-verbs={desk ? "" : undefined} className="ml-auto flex gap-1">
          {verbs}
        </span>
      </div>
      {custody === "controlled" && row.dialogs && row.dialogs.length > 0 && (
        <p data-tone="caution">
          Revit waits on {dialogWords(row.dialogs)}. Answer it in Revit before running another
          action.
        </p>
      )}
      {phase === "ready" && <SyncDocuments {...{ session, refusal }} />}
      {execution && <p className="text-ink-2">{execution}</p>}
      {strip}
    </section>
  );
}

export function RevitGroup({
  machine,
  refusal,
  session,
}: {
  machine: DiscoveryMachine;
  refusal: string | null;
  session?: string;
}) {
  const desk = useDeskDoor();
  const sessions = machine.revit.sessions;
  const { revits } = useOpenOwner();
  const shown =
    session &&
    (Object.keys(revits).find((launchId) => revits[launchId]!.was.includes(session)) ?? session);
  const selected = shown ? sessions?.filter((entry) => keyOf(entry) === shown) : sessions;
  const bridgeId = session && selected?.[0] && sessionRow(selected[0]);
  return (
    <div className="flex flex-col gap-2" aria-label="Revit runtime">
      {desk && <Button kind="quiet" label="Show the desk" onPress={() => desk.reveal(bridgeId)} />}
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
        <>
          <p className="text-ink-2">
            {session
              ? "This Revit window is gone. Choose another from the Desk."
              : "No Revit is running."}
          </p>
          {shown && <LastNotice launchId={shown} />}
        </>
      ) : (
        selected.map((entry) => (
          <SessionHealth key={sessionKey(entry)} session={entry} refusal={refusal} />
        ))
      )}
    </div>
  );
}
