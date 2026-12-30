import { useState, type ReactNode } from "react";
import { z } from "zod";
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

const Throwaway = ({ titles }: { titles: readonly string[] }) => (
  <p>
    Any edits in {titles.join(", ")} will not be kept, even if saved: throwaway copies are deleted
    with this Revit. To keep the edits, cancel and use Save As.
  </p>
);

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

const told = ({ kind, label }: OpenOutcome) => ({
  kind,
  text:
    kind === "refused"
      ? label
      : kind === "ok"
        ? "The request ended."
        : "Check the Revit window to confirm the change.",
  detail: label,
});

const resetSchema = z.object({
  session: z.object({ launchId: z.string() }),
  reopenedDocuments: z.array(z.object({ title: z.string() })),
  documentsNotReopened: z.array(
    z.object({ title: z.string(), reason: z.string(), path: z.string().nullish() }),
  ),
});

function restarted({ label, result }: OpenOutcome) {
  const { session, reopenedDocuments, documentsNotReopened } = resetSchema.parse(result);
  const { launchId } = session;
  const back = reopenedDocuments.map(({ title }) => title).join(", ");
  if (!documentsNotReopened.length)
    return {
      launchId,
      kind: "ok" as const,
      text: back ? `Revit restarted and reopened ${back}.` : "Revit restarted.",
      detail: label,
    };
  const [first, ...others] = documentsNotReopened;
  const titles = documentsNotReopened.map(({ title }) => title).join(", ");
  return {
    launchId,
    kind: "advisory" as const,
    text: !others.length
      ? `Not reopened: ${first!.title} (${first!.reason})`
      : titles.length <= 80
        ? `Not reopened: ${titles}`
        : `${documentsNotReopened.length} documents were not reopened`,
    detail: [
      ...documentsNotReopened.map(({ title, reason, path }) =>
        [`${title}: ${reason}`, path].filter(Boolean).join("\n"),
      ),
      ...(back ? [`Reopened: ${back}`] : []),
    ].join("\n"),
  };
}

export function LastNotice({ launchId }: { launchId: string }) {
  const { revits, tell } = useOpenOwner();
  const notice = revits[launchId]?.notice;
  return (
    notice && (
      <div className="flex gap-2">
        <OutcomeLine {...notice} />
        <Button kind="quiet" label="dismiss" onPress={() => tell(launchId, null)} />
      </div>
    )
  );
}

export function LostRevitNotices({ sessions }: { sessions: readonly DiscoverySession[] }) {
  const { revits } = useOpenOwner();
  return Object.entries(revits)
    .filter(
      ([id, { notice }]) =>
        notice && notice.kind !== "ok" && !sessions.some(({ row }) => row.launchId === id),
    )
    .map(([id]) => <LastNotice key={id} launchId={id} />);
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
  const row = session.row;
  const custody = custodyOf(row);
  const phase = phaseOf(row);
  const blocked = refusal ?? controlRefusal(row);
  const owner = useOpenOwner();
  const busy = owner.busy.has(row.launchId);
  const run = async (command: Command, policy: Policy) => {
    try {
      const outcome = await owner.run(
        row.launchId,
        lifecycleRequest(command, session, policy),
        blocked,
      );
      if (command === "restart" && outcome.kind === "ok") {
        const { launchId, ...notice } = restarted(outcome);
        owner.tell(row.launchId, notice, launchId);
      } else owner.tell(row.launchId, told(outcome));
    } catch (caught) {
      owner.tell(row.launchId, {
        kind: "error",
        text: "Tools couldn’t complete the request for this Revit window.",
        detail: String(caught),
      });
    } finally {
      if (command === "stop") setStopOpen(false);
      else setRestartOpen(false);
    }
  };
  const selector = `--launch ${row.launchId}`;
  const force = phase === "unresponsive" || phase === "booting";
  const pid = pidOf(row);
  const throwaway = (session.documents ?? [])
    .filter((document) => document.isDisposableCopy)
    .map(documentName);
  const stakes = (
    <>
      <Stakes session={session} />
      {!!throwaway.length && <Throwaway titles={throwaway} />}
    </>
  );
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
          hint={`pe-revit session reset ${selector} --reopen-documents --unsaved ${keeps ? "keep" : "discard"}`}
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
              hint={`pe-revit session reset ${selector} --reopen-documents --unsaved discard`}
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
                {phase === "booting"
                  ? "Revit is still starting, so nothing can be saved. Force stop ends it and loses anything already opened in it."
                  : "Revit is not answering, so nothing can be saved. Force stop ends it and loses unsaved edits."}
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
  return { verbs, strip: <LastNotice launchId={row.launchId} /> };
}
