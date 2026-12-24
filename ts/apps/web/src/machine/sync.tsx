import { useState } from "react";
import {
  documentActTargetSchema,
  instancesActions,
  type DocumentActTarget,
  type HoldingsReadingResult,
  type MachineSession,
} from "@pe/host-contracts/agent";
import { OutcomeLine } from "@pe/ui/write";
import { useResourceReading } from "#/host/environment-state";
import { useOpenOwner, type OpenOutcome } from "./context";
import { Arm } from "./lifecycle";
import { hhmm } from "./model";
import {
  canSync,
  documentName,
  executionRefusal,
  processOf,
  selectionOf,
  type OpenDocument,
} from "./session";

const LISTED = 8;
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const Unread = ({ why }: { why: string }) => (
  <>
    <p>
      Tools can’t show what this sync will publish. You can still sync; it publishes every edit in
      this document.
    </p>
    <p>Reason: {why}</p>
  </>
);

function Published({ documentKey }: { documentKey: DocumentActTarget["key"] }) {
  const reading = useResourceReading<HoldingsReadingResult>({
    kind: "sdk",
    read: "holdings",
    section: "elements",
    key: documentKey,
    limit: LISTED,
  });
  if (reading.state === "failed") return <Unread why={reading.message} />;
  if (reading.state !== "ready") return <p>Reading what this sync will publish…</p>;
  const held = reading.observation;
  if (held.state === "refused") return <Unread why={held.detail} />;
  const changed = held.rows.flatMap((row) =>
    typeof row !== "string" && row.changedSinceSync ? [row] : [],
  );
  const unchanged = held.elementCount - held.changedCount - held.changeUnknownCount;
  return (
    <>
      <p className="font-strong">This sync will publish:</p>
      <ul>
        {held.unsaved && <li>unsaved edits, saved first</li>}
        {held.savedNotSynced && <li>edits saved on this PC and not synced yet</li>}
        {held.savedNotSynced === null && <li>unknown: whether saved edits are waiting to sync</li>}
        {!held.unsaved && held.savedNotSynced === false && <li>no edits that Revit reports</li>}
      </ul>
      {held.changedCount > 0 && (
        <>
          <p>{count(held.changedCount, "element")} you hold changed since the last sync:</p>
          <ul>
            {changed.map((row) => (
              <li key={row.id}>{[row.category, row.name ?? row.id].filter(Boolean).join(" · ")}</li>
            ))}
            {held.changedCount > changed.length && (
              <li>and {held.changedCount - changed.length} more</li>
            )}
          </ul>
        </>
      )}
      {held.changeUnknownCount > 0 && (
        <p>
          You hold {count(held.changeUnknownCount, "element")} that Revit can’t compare with the
          last sync.
        </p>
      )}
      {unchanged > 0 && <p>You also hold {count(unchanged, "element")} with no change.</p>}
      <p>
        Held elements are not a full list of edits; deletions are not shown. You keep what you hold
        after the sync. Read at {hhmm(held.observedAtUtc)} UTC.
      </p>
    </>
  );
}

function SyncDocument({
  session,
  document,
  refusal,
}: {
  session: MachineSession;
  document: OpenDocument;
  refusal: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<OpenOutcome | null>(null);
  const owner = useOpenOwner();
  const act = documentActTargetSchema.safeParse({ key: document.key, fence: document.fence }).data;
  const blocked =
    refusal ??
    executionRefusal(session.row) ??
    (act ? null : "Revit has not identified this document yet.");
  const sync = async () => {
    const request = instancesActions["instances.save"].input.parse({
      session: { selection: selectionOf(session.row), process: processOf(session.row) },
      document: act,
      to: { kind: "central" },
    });
    setOutcome(await owner.control("sync", { request, refusal: blocked }).run());
    setOpen(false);
  };
  return (
    <li className="flex flex-wrap items-center gap-2">
      <span>{documentName(document)}</span>
      <Arm
        open={open}
        onOpenChange={setOpen}
        label="sync"
        hint={`Review, then sync ${documentName(document)} with central`}
        refusal={blocked}
        busy={owner.busy() !== null}
        target={documentName(document)}
        commit="sync with central"
        says={open && act ? <Published documentKey={act.key} /> : null}
        onCommit={() => void sync()}
      />
      {outcome && (
        <OutcomeLine
          kind={outcome.kind}
          text={
            outcome.kind === "ok"
              ? "Synced with central."
              : outcome.kind === "refused"
                ? "Not synced."
                : "The sync may have run. Check Revit before trying again."
          }
          detail={outcome.kind === "ok" ? undefined : outcome.label}
        />
      )}
    </li>
  );
}

export function SyncDocuments({
  session,
  refusal,
}: {
  session: MachineSession;
  refusal: string | null;
}) {
  const documents = (session.documents ?? []).filter(canSync);
  return documents.length ? (
    <ul aria-label="Documents that sync with central">
      {documents.map((document, index) => (
        <SyncDocument key={document.openId ?? index} {...{ session, document, refusal }} />
      ))}
    </ul>
  ) : null;
}
