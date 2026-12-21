/**
 * The per-Revit lifecycle, one hook for the Running desk and the machine drawer: `useLifecycle`
 * returns the verbs (hr only when the SDK says `shape.reload === "hot"`, and Stop) and the outcome
 * line, as two slots a session row places. A verb arms by opening its consequence beside it (an
 * overlay popover); Escape, a click away or cancel disarms. Every verb is an `instances.*` semantic
 * action; the SDK resolves the Revit from the selection (pid for an icon-started Revit, id
 * otherwise). Nothing is edit first (ADR 0016).
 *
 * Stop and hr both arm first and offer explicit keep (`--unsaved keep`) and discard
 * (`--unsaved discard`) inside their popovers, with no implicit discard.
 */
import { useState, type ReactNode } from "react";
import {
  instancesActions,
  nativeProcessSchema,
  type MachineSession,
} from "@pe/host-contracts/agent";
import { Hint } from "@pe/ui/overlay";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button, Chip, OutcomeLine, type Outcome } from "@pe/ui/write";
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
  open: boolean;
  onOpenChange: (open: boolean) => void;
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
  const inert = !!p.refusal || p.busy;
  const tip = p.refusal || p.hint;
  const trigger = (t: { interestfor?: string }) => (
    <PopoverTrigger
      {...t}
      data-control="framed"
      aria-label={p.label}
      aria-pressed={p.open}
      aria-busy={p.busy || undefined}
      aria-disabled={inert || undefined}
      className="relative"
      onClick={(e) => {
        if (inert) e.preventDefault();
      }}
    >
      <span className="inline-flex items-center gap-1">{p.label}</span>
    </PopoverTrigger>
  );
  return (
    <Popover open={p.open} onOpenChange={(next) => p.onOpenChange(inert ? false : next)}>
      {tip ? <Hint text={tip} trigger={trigger} /> : trigger({})}
      <PopoverContent
        aria-label={`${p.commit}, ${p.target}`}
        side="bottom"
        align="end"
        style={{ inlineSize: "min(24rem, 92vw)" }}
      >
        <div className="grid gap-gutter">
          <p>
            <span className="font-strong">{p.commit}</span> {p.target}
          </p>
          <p className="text-ink-2">{p.says}</p>
          <div className="flex flex-wrap justify-end gap-1">
            <PopoverClose data-control="quiet" aria-label="cancel" className="relative">
              cancel
            </PopoverClose>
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
      </PopoverContent>
    </Popover>
  );
}

type Command = "restart" | "stop";

/** Validate the exact incarnation and policy before binding a kernel lifecycle verb. */
function lifecycleRequest(command: Command, session: MachineSession, unsaved: "keep" | "discard") {
  const refusal = executionRefusal(session.row);
  if (refusal) throw Error(refusal);
  const key = `instances.${command}` as const;
  const process = processOf(session.row);
  if (!process) throw Error("This Revit has no process yet; wait until it is launched.");
  const input = instancesActions[key].input.parse({
    session: { selection: selectionOf(session.row), process: nativeProcessSchema.parse(process) },
    unsaved,
    ...(command === "stop" ? { force: phaseOf(session.row) === "unresponsive" } : {}),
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
  const [stopOpen, setStopOpen] = useState(false);
  const [hrOpen, setHrOpen] = useState(false);
  const [outcome, setOutcome] = useState<{ kind: Outcome["kind"]; detail: string } | null>(null);
  const row = session.row;
  const phase = phaseOf(row);
  const blocked = refusal ?? executionRefusal(row);
  const unsaved = unsavedOf(session);
  const owner = useOpenOwner();
  const busy = owner.busy() !== null;
  const run = async (command: Command, policy: "keep" | "discard") => {
    try {
      const { input } = lifecycleRequest(command, session, policy);
      const result = outcomeOf(
        await owner.control(command, { request: input, refusal: blocked }).run(),
      );
      setOutcome({ kind: result.kind === "receipt" ? "ok" : result.kind, detail: result.label });
    } catch (caught) {
      setOutcome({ kind: "error", detail: String(caught) });
    } finally {
      if (command === "stop") setStopOpen(false);
      else setHrOpen(false);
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
          open={hrOpen}
          onOpenChange={setHrOpen}
          {...{ label: "hr", refusal: blocked, busy, target, commit: "restart, save first" }}
          hint={`pe-revit session hr ${selector} --restart --unsaved keep`}
          says={`${said} Restart reopens saved documents. Save first saves before restarting and refuses unsaveable documents; discard drops unsaved edits.`}
          onCommit={() => run("restart", "keep")}
        >
          <Button
            label="restart, discard edits"
            hint={`pe-revit session hr ${selector} --restart --unsaved discard`}
            {...{ refusal: blocked, busy }}
            onPress={() => run("restart", "discard")}
          />
        </Arm>
      ) : null}
      <Arm
        open={stopOpen}
        onOpenChange={setStopOpen}
        {...{ label: stopLabel, refusal: blocked, busy, target }}
        hint={`pe-revit session stop ${selector}`}
        commit={`${stopLabel}, keep work`}
        says={`${said} Tools will save changes and sync cloud models before closing Revit.${
          row.case === "observed-active" ? " Tools takes control of this window to stop it." : ""
        }`}
        onCommit={() => run("stop", "keep")}
      >
        <Button
          label="stop, discard edits"
          hint={`pe-revit session stop ${selector} --unsaved discard`}
          {...{ refusal: blocked, busy }}
          onPress={() => run("stop", "discard")}
        />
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
