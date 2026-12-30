import { useState, type ReactNode } from "react";
import {
  instancesActions,
  nativeProcessSchema,
  type DiscoverySession,
} from "@pe/host-contracts/agent";
import { Hint } from "@pe/ui/overlay";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button, Chip, OutcomeLine } from "@pe/ui/write";
import {
  custodyOf,
  documentName,
  controlRefusal,
  nameOf,
  phaseOf,
  pidOf,
  processOf,
  selectionOf,
  stakeOf,
  type OpenDocument,
} from "./session";
import { useOpenOwner, type OpenOutcome } from "./context";
import { hhmm } from "./model";

export const PidChip = ({ pid }: { pid: number }) => (
  <Chip hint="process id; the SDK addresses a Revit with no session name by it">pid {pid}</Chip>
);

export function Arm(p: {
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
          <div className="grid gap-1 text-ink-2">{p.says}</div>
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

type Policy = "keep" | "discard" | "force";

export function stakeWords(session: DiscoverySession, document: OpenDocument) {
  const { unsaved, unsynced } = stakeOf(session, document);
  return [
    unsaved === null ? "unknown whether saved" : unsaved && "unsaved edits",
    unsynced === null ? "unknown whether synced" : unsynced && "saved here, not synced",
  ]
    .filter(Boolean)
    .join("; ");
}

function Stakes({ session }: { session: DiscoverySession }) {
  const { documents, documentsLeg } = session;
  if (!documents)
    return <p>Its open documents are unknown until it answers. Work in them may be lost.</p>;
  const rows = documents.flatMap((document, index) => {
    const said = stakeWords(session, document);
    return said.length
      ? [
          <li key={document.fence.openSequence ?? index}>
            <span className="font-strong">{documentName(document)}</span>: {said}
          </li>,
        ]
      : [];
  });
  return (
    <>
      {rows.length ? <ul>{rows}</ul> : <p>Nothing is unsaved or waiting to sync.</p>}
      <p>Read at {hhmm(documentsLeg.observedAtUtc)} UTC.</p>
    </>
  );
}

const CloudEdited = ({ titles, verb }: { titles: readonly string[]; verb: string }) => (
  <p>
    {verb} can’t save an edited cloud model. To keep the edits in {titles.join(", ")}, cancel and
    sync with central first. Otherwise the edits will be lost.
  </p>
);

function lifecycleRequest(command: Command, session: DiscoverySession, policy: Policy) {
  const refusal = controlRefusal(session.row);
  if (refusal) throw Error(refusal);

  const process = processOf(session.row);
  if (!process) throw Error("This Revit has no process yet; wait until it is launched.");
  const request = {
    session: { selection: selectionOf(session.row), process: nativeProcessSchema.parse(process) },
    unsaved: policy === "keep" ? "keep" : "discard",
  };
  return command === "stop"
    ? {
        key: "instances.stop" as const,
        input: instancesActions["instances.stop"].input.parse({
          ...request,
          force: policy === "force",
        }),
      }
    : {
        key: "instances.restart" as const,
        input: instancesActions["instances.restart"].input.parse(request),
      };
}

export function useLifecycle({
  session,
  refusal,
}: {
  session: DiscoverySession;
  refusal: string | null;
}): { verbs: ReactNode; strip: ReactNode } {
  const [stopOpen, setStopOpen] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);
  const [outcome, setOutcome] = useState<{
    kind: OpenOutcome["kind"] | "error";
    detail: string;
  } | null>(null);
  const row = session.row;
  const custody = custodyOf(row);
  const phase = phaseOf(row);
  const blocked = refusal ?? controlRefusal(row);
  const owner = useOpenOwner();
  const busy = owner.busy;
  const run = async (command: Command, policy: Policy) => {
    try {
      const result = await owner.run(lifecycleRequest(command, session, policy), blocked);
      setOutcome({ kind: result.kind, detail: result.label });
    } catch (caught) {
      setOutcome({ kind: "error", detail: String(caught) });
    } finally {
      if (command === "stop") setStopOpen(false);
      else setRestartOpen(false);
    }
  };
  const selector = `--launch ${row.launchId}`;
  const force = phase === "unresponsive";
  const pid = pidOf(row);
  const stakes = <Stakes session={session} />;
  const cloudEdited = (session.documents ?? [])
    .filter(
      (document) => Boolean(document.key.cloudModelGuid) && stakeOf(session, document).unsaved,
    )
    .map(documentName);
  const keeps = !cloudEdited.length;
  const stopPolicy: Policy = force ? "force" : keeps ? "keep" : "discard";
  const target = `Revit ${row.revitMajorYear} ${nameOf(row)}${pid ? ` · pid ${pid}` : ""}`;
  const verbs = (
    <>
      {phase === "ready" && custody === "controlled" ? (
        <Arm
          open={restartOpen}
          onOpenChange={setRestartOpen}
          {...{ label: "restart", refusal: blocked, busy, target }}
          hint={`pe-revit session hr ${selector} --restart --unsaved ${keeps ? "keep" : "discard"}`}
          commit={keeps ? "restart, save first" : "restart, discard edits"}
          says={
            <>
              {stakes}
              {keeps ? (
                <p>
                  Restart reopens saved documents. Save first saves before restarting and refuses
                  unsaveable documents; discard drops unsaved edits.
                </p>
              ) : (
                <CloudEdited titles={cloudEdited} verb="Restart" />
              )}
            </>
          }
          onCommit={() => run("restart", keeps ? "keep" : "discard")}
        >
          {keeps && (
            <Button
              label="restart, discard edits"
              hint={`pe-revit session hr ${selector} --restart --unsaved discard`}
              {...{ refusal: blocked, busy }}
              onPress={() => run("restart", "discard")}
            />
          )}
        </Arm>
      ) : null}
      <Arm
        open={stopOpen}
        onOpenChange={setStopOpen}
        {...{ label: force ? "force stop" : "stop", refusal: blocked, busy, target }}
        hint={`pe-revit session stop ${selector} --unsaved ${force ? "discard --force" : stopPolicy}`}
        commit={
          force ? "force stop, discard edits" : keeps ? "save and stop" : "stop, discard edits"
        }
        says={
          <>
            {stakes}
            {force ? (
              <p>
                Revit is not answering, so nothing can be saved. Force stop ends it and loses
                unsaved edits.
              </p>
            ) : keeps ? (
              <p>
                Save and stop saves each edited document to its file, then closes Revit. If one
                can’t be saved, Revit stays open.
              </p>
            ) : (
              <CloudEdited titles={cloudEdited} verb="Stop" />
            )}
            <p>Stop never syncs. Saved edits that are not synced stay on this PC.</p>
          </>
        }
        onCommit={() => run("stop", stopPolicy)}
      >
        {!force && keeps && (
          <Button
            label="stop, discard edits"
            hint={`pe-revit session stop ${selector} --unsaved discard`}
            {...{ refusal: blocked, busy }}
            onPress={() => run("stop", "discard")}
          />
        )}
      </Arm>
    </>
  );
  const strip = outcome && (
    <OutcomeLine
      kind={outcome.kind}
      text={
        outcome.kind === "refused"
          ? outcome.detail
          : outcome.kind === "error"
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
