import { useState } from "react";
import {
  instancesActions,
  type DocumentActTarget,
  type HoldingsReadingResult,
  type DiscoverySession,
} from "@pe/host-contracts/agent";
import { OutcomeLine } from "@pe/ui/write";
import { useResourceReading } from "#/host/environment-state";
import { useOpenOwner, type OpenOutcome } from "./context";
import { Arm, stakeWords } from "./lifecycle";
import { hhmm } from "./model";
import {
  canSync,
  documentActOf,
  documentName,
  controlRefusal,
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
  return (
    <>
      <p className="font-strong">This sync will publish:</p>
      <ul>
        {held.unsaved && <li>unsaved edits, saved first</li>}
        {held.savedNotSynced && <li>edits saved on this PC and not synced yet</li>}
        {held.savedNotSynced === null && <li>unknown: whether saved edits are waiting to sync</li>}
        {!held.unsaved && held.savedNotSynced === false && <li>no edits that Revit reports</li>}
      </ul>
      {held.elementCount > 0 && (
        <>
          <p>You hold {count(held.elementCount, "borrowed element")}:</p>
          <ul>
            {held.rows.map((id) => (
              <li key={id}>Element {id}</li>
            ))}
            {held.elementCount > held.rows.length && (
              <li>and {held.elementCount - held.rows.length} more</li>
            )}
          </ul>
        </>
      )}
      {held.worksetCount > 0 && <p>You hold {count(held.worksetCount, "checked-out workset")}.</p>}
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
  act,
  refusal,
}: {
  session: DiscoverySession;
  document: OpenDocument;
  act: DocumentActTarget | undefined;
  refusal: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<OpenOutcome | null>(null);
  const owner = useOpenOwner();
  const process = processOf(session.row);
  const blocked =
    refusal ??
    controlRefusal(session.row) ??
    (act && process ? null : "Revit has not identified this document and process yet.");
  const sync = async () => {
    const request = instancesActions["instances.save"].input.parse({
      session: { selection: selectionOf(session.row), process },
      document: act,
      to: { kind: "central" },
    });
    setOutcome(
      await owner.run(session.row.launchId, { key: "instances.save", input: request }, blocked),
    );
    setOpen(false);
  };
  const status = stakeWords(session, document);
  return (
    <li className="flex flex-wrap items-center gap-2">
      <span>{documentName(document)}</span>
      {status && <span className="text-small text-ink-2">{status}</span>}
      {canSync(document) && (
        <Arm
          open={open}
          onOpenChange={setOpen}
          label="sync"
          hint={`Review, then sync ${documentName(document)} with central`}
          refusal={blocked}
          busy={owner.busy.has(session.row.launchId)}
          target={documentName(document)}
          commit="sync with central"
          says={open && act ? <Published documentKey={act.key} /> : null}
          onCommit={() => void sync()}
        />
      )}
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
  session: DiscoverySession;
  refusal: string | null;
}) {
  const documents = session.documents ?? [];
  return documents.length ? (
    <ul aria-label="Open documents">
      {documents.map((document, index) => {
        const act = documentActOf(document);
        return (
          <SyncDocument
            key={JSON.stringify(act) ?? index}
            {...{ session, document, act, refusal }}
          />
        );
      })}
    </ul>
  ) : null;
}
