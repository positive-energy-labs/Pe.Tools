import {
  holdingsReadingSchema,
  machineAttachments,
  type HoldingsReadingResult,
  type Machine,
} from "@pe/host-contracts/agent";
import { formatProcessStartUtc } from "@positive-energy/revit-client/pe-service";
import { createHash } from "node:crypto";
import { z } from "zod";

type HoldingsReading = z.infer<typeof holdingsReadingSchema>;

export function readHoldings(machine: Machine, request: HoldingsReading): HoldingsReadingResult {
  const refuse = (code: string, detail: string) => ({ state: "refused" as const, code, detail });
  if (
    machine.legs.sessions?.error ||
    !machine.legs.sessions?.observedAtUtc ||
    !machine.revit.sessions
  )
    return refuse("holdings.sessions-unavailable", "Session census is unread or failed.");
  const sessions = machine.revit.sessions;
  const current = sessions.flatMap((session) => {
    const proc = session.row.process;
    if (!proc) return [];
    const processStartUtc = formatProcessStartUtc(proc.startTimeUtcTicks);
    return [{ session, rawProcess: proc, process: { pid: proc.pid, processStartUtc } }];
  });
  const open = sessions.flatMap((session) =>
    session.documentsLeg.observedAtUtc && !session.documentsLeg.error
      ? (session.documents ?? [])
          .filter((doc) => doc.key.id === request.key)
          .map((document) => ({ session, document }))
      : [],
  );
  const attached = machineAttachments(machine).flatMap((attachment) =>
    (attachment.documents ?? [])
      .filter((document) => document.key === request.key)
      .map((document) => ({ attachment, document })),
  );
  const [held] = open;
  const [bridged] = attached;
  if (
    open.length > 1 ||
    attached.length > 1 ||
    (held &&
      bridged &&
      !current.some(
        ({ session, process }) =>
          session === held.session &&
          process.pid === bridged.attachment.pid &&
          Date.parse(process.processStartUtc) === bridged.attachment.processStartUtcUnixMs &&
          String(held.document.fence.openSequence) === bridged.document.openId,
      ))
  )
    return refuse("ambiguous", "Several open documents hold this key.");
  if (
    !machine.legs.attachments?.observedAtUtc ||
    machine.legs.attachments.error ||
    (!held &&
      current.some(
        ({ session }) =>
          !session.documentsLeg.observedAtUtc ||
          session.documentsLeg.error ||
          session.documents === null,
      )) ||
    machine.revit.unclassifiedAttachments.some(({ documents }) => documents === null)
  )
    return refuse(
      "holdings.documents-unavailable",
      "Open-document observation is unread or failed.",
    );
  if (!held)
    return refuse("holdings.document-missing", "This document has no open SDK roster row.");
  const session = held.session;
  const row = session.row;
  const found = current.find((candidate) => candidate.session === session);
  const process = found?.process;
  if (!found || !process)
    return refuse("holdings.session-missing", "The document has no observed process.");
  if (row.execution?.allowed === false)
    return refuse(
      "holdings.foreign-runtime",
      row.execution?.detail ?? "Runtime ownership is not verified.",
    );
  if (!session.holdingsLeg.observedAtUtc || session.holdingsLeg.error || session.holdings === null)
    return refuse(
      "holdings.unavailable",
      session.holdingsLeg.error ?? "Holdings have not been observed.",
    );
  const document = session.holdings.find((doc) => doc.documentKeyId === request.key);
  if (!document)
    return refuse(
      "holdings.document-unobserved",
      "The holdings observation does not name this document.",
    );
  const ordered = [...document.borrowedElementIds].sort((a, b) => a - b);
  const sortedWorksets = [...document.checkedOutWorksetIds].sort((a, b) => a - b);
  const selected = request.section === "worksets" ? sortedWorksets : ordered;
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        process,
        key: request.key,
        openId: String(held.document.fence.openSequence),
        document,
        section: request.section,
      }),
    )
    .digest("hex");
  let offset = 0;
  if (request.cursor) {
    try {
      const cursor = JSON.parse(Buffer.from(request.cursor, "base64url").toString("utf8")) as {
        digest: string;
        offset: number;
      };
      if (cursor.digest !== digest)
        return refuse(
          "holdings.stale-cursor",
          "Holdings content or target changed; begin a new read.",
        );
      if (!Number.isInteger(cursor.offset) || cursor.offset < 0 || cursor.offset > selected.length)
        return refuse("holdings.invalid-cursor", "Cursor offset is invalid.");
      offset = cursor.offset;
    } catch {
      return refuse("holdings.invalid-cursor", "Cursor is invalid.");
    }
  }
  const rows = selected.slice(offset, offset + request.limit);
  if (Buffer.byteLength(JSON.stringify(rows), "utf8") > 65536)
    return refuse("holdings.page-too-large", "This page exceeds 64 KiB; request a smaller limit.");
  const next = offset + rows.length;
  return {
    state: "ok" as const,
    process: found.rawProcess,
    session: { id: row.launchId },
    key: request.key,
    title: held.document.key.title ?? request.key,
    observedAtUtc: session.holdingsLeg.observedAtUtc,
    leg: session.holdingsLeg,
    source: "SDK docs.holdings via canonical Machine",
    digest,
    empty: ordered.length === 0 && sortedWorksets.length === 0,
    savedNotSynced: document.hasSavedNotSyncedChanges ?? null,
    unsaved: document.hasUnsavedChanges,
    workshared: document.isWorkshared,
    section: request.section,
    total: selected.length,
    elementCount: ordered.length,
    worksetCount: sortedWorksets.length,
    offset,
    rows,
    nextCursor:
      next < selected.length
        ? Buffer.from(JSON.stringify({ digest, offset: next })).toString("base64url")
        : null,
  };
}
