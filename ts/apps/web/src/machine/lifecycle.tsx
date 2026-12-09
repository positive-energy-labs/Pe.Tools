/**
 * The per-Revit lifecycle, one hook for the Running desk and the machine drawer: `useLifecycle`
 * returns the verbs (hr only when the SDK says `shape.reload === "hot"`, and Stop) and the outcome
 * line, as two slots a session row places. A verb arms by opening its consequence beside it (an
 * overlay popover); Escape, a click away or cancel disarms. Every verb is an `instances.*` semantic
 * action; the SDK resolves the Revit from the selection (pid for an icon-started Revit, id
 * otherwise). Nothing is edit first (ADR 0016).
 *
 * Stop always passes `--unsaved keep` for a lay user; discard is offered only for a checkout
 * session (host ledger 2026-10-09 ruling 9). hr restarts and discards, so it arms first too.
 */
import { useId, useState, type ReactNode } from "react";
import { instancesActions, nativeProcessSchema, type MachineSession } from "@pe/agent-contracts";
import { Popover } from "@pe/ui/overlay";
import { Button, Chip, OutcomeLine, type Outcome } from "@pe/ui/write";
import "#/ui.css";
import {
  executionRefusal,
  nameOf,
  phaseOf,
  pidOf,
  processOf,
  selectionOf,
  selectorWords,
  unsavedOf,
} from "./session";
import { outcomeOf, useOpenOwner } from "./context";

export const PidChip = ({ pid }: { pid: number }) => (
  <Chip hint="process id; the SDK addresses a Revit with no session name by it">pid {pid}</Chip>
);

/** An armed verb: its press opens what it will do; the commit inside is the only filled blue. */
function Arm(p: {
  id: string;
  label: string;
  hint: string;
  refusal: string | null;
  busy: boolean;
  target: string;
  says: ReactNode;
  commit: string;
  onCommit: () => void;
  children?: ReactNode;
}) {
  const [armed, setArmed] = useState(false);
  return (
    <Popover
      id={p.id}
      label={`${p.commit}, ${p.target}`}
      onToggle={setArmed}
      trigger={(t) => (
        <Button
          {...t}
          {...{ label: p.label, hint: p.hint, refusal: p.refusal, busy: p.busy }}
          pressed={armed}
        />
      )}
    >
      <div className="grid max-w-sm gap-gutter p-gutter">
        <p>
          <span className="font-strong">{p.commit}</span> {p.target}
        </p>
        <p className="text-ink-2">{p.says}</p>
        <div className="flex flex-wrap justify-end gap-1">
          <Button kind="quiet" label="cancel" {...{ commandfor: p.id, command: "hide-popover" }} />
          {p.children}
          <Button
            kind="commit"
            label={p.commit}
            busy={p.busy}
            refusal={p.refusal}
            onPress={p.onCommit}
          />
        </div>
      </div>
    </Popover>
  );
}

type Command = "restart" | "stop";

/** Validate the exact incarnation and policy before binding a kernel lifecycle verb. */
function lifecycleRequest(command: Command, session: MachineSession, unsaved?: "keep" | "discard") {
  const refusal = executionRefusal(session.row);
  if (refusal) throw Error(refusal);
  const key = `instances.${command}` as const;
  const process = processOf(session.row);
  if (!process) throw Error("This Revit has no process yet; wait until it is launched.");
  const input = instancesActions[key].input.parse({
    session: { selection: selectionOf(session.row), process: nativeProcessSchema.parse(process) },
    ...(command === "stop" ? { force: phaseOf(session.row) === "unresponsive", unsaved } : {}),
  });
  return { key, input };
}

export function useLifecycle({
  session,
  refusal,
  hr = true,
}: {
  session: MachineSession;
  /** Present, every verb refuses with it (a fixture). */
  refusal?: string | null;
  /** False where hr is not offered (the drawer and the tray keep it on the Running list). */
  hr?: boolean;
}): { verbs: ReactNode; strip: ReactNode } {
  const [stopId, hrId] = [useId(), useId()];
  const [outcome, setOutcome] = useState<{ kind: Outcome["kind"]; detail: string } | null>(null);
  const row = session.row;
  const phase = phaseOf(row);
  const checkout = row.shape.payload === "checkout";
  const blocked = refusal ?? executionRefusal(row);
  const unsaved = unsavedOf(session);
  const owner = useOpenOwner();
  const busy = owner.busy() !== null;
  const run = async (command: Command, policy?: "keep" | "discard") => {
    try {
      const { input } = lifecycleRequest(command, session, policy);
      const result = outcomeOf(
        await owner.control(command, { request: input, refusal: blocked }).run(),
      );
      setOutcome({ kind: result.kind === "receipt" ? "ok" : result.kind, detail: result.label });
    } catch (caught) {
      setOutcome({ kind: "error", detail: String(caught) });
    } finally {
      document.getElementById(command === "stop" ? stopId : hrId)?.hidePopover();
    }
  };
  const selector = selectorWords(row);
  const stopLabel = phase === "unresponsive" ? "force stop" : "stop";
  const pid = pidOf(row);
  const said =
    session.documents === null
      ? "Its documents are unknown until it answers."
      : unsaved.length
        ? `Unsaved: ${unsaved.map((document) => document.title ?? document.path).join(", ")}.`
        : "Nothing is unsaved.";
  const target = `Revit ${row.year} ${nameOf(row)}${pid ? ` · pid ${pid}` : ""}`;
  const verbs = (
    <>
      {hr && row.shape.reload === "hot" ? (
        <Arm
          {...{ id: hrId, label: "hr", refusal: blocked, busy, target, commit: "restart" }}
          hint="Restart this Revit window and reopen its documents. Unsaved edits are discarded."
          says={
            <span data-tone="caution">
              {said} hr restarts this Revit and reopens its documents; unsaved edits are discarded.
            </span>
          }
          onCommit={() => run("restart")}
        />
      ) : null}
      <Arm
        {...{ id: stopId, label: stopLabel, refusal: blocked, busy, target }}
        hint={`pe-revit session stop ${selector}`}
        commit={`${stopLabel}, keep work`}
        says={`${said} Tools will save changes and sync cloud models before closing Revit.${
          row.case === "observed-active" ? " Tools takes control of this window to stop it." : ""
        }`}
        onCommit={() => run("stop", "keep")}
      >
        {checkout ? (
          <Button
            label="stop, discard edits"
            hint={`pe-revit session stop ${selector} --unsaved discard; offered only for a checkout session`}
            {...{ refusal: blocked, busy }}
            onPress={() => run("stop", "discard")}
          />
        ) : null}
      </Arm>
    </>
  );
  const strip = outcome && (
    <OutcomeLine
      kind={outcome.kind}
      text={
        outcome.kind === "refused" || outcome.kind === "error"
          ? "Tools couldn’t complete the request for this Revit window."
          : outcome.kind === "ok"
            ? "The request ended."
            : "Check the Revit window to confirm the change."
      }
      detail={outcome.detail}
    />
  );
  return { verbs, strip };
}
