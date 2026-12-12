import { sameOpenFence, type DocumentActTarget, type DocumentKey } from "@pe/host-contracts/agent";
import { Refused, type FleetDocument, type RevitFleet } from "@pe/host-core";
import { Effect } from "effect";
import { readOriginalProcess, type NativeProcess } from "./native-receipts.ts";

type DocumentSelection = DocumentKey | (DocumentActTarget & { session?: string });

export interface ResolvedDocumentSession {
  readonly sessionId: string;
  readonly sdkSessionId: string | null;
  readonly processId: number;
  readonly processStartUtcUnixMs: number;
  readonly year: number;
  readonly document: FleetDocument & { readonly isFamilyDocument?: boolean };
}

const refused = (message: string, problem = "domain.refused") =>
  new Refused({ problem, status: 409, message });

async function matchDocument(
  fleet: Pick<RevitFleet["Service"], "roster">,
  target: DocumentSelection,
): Promise<ResolvedDocumentSession> {
  // effect-edge: island, phase 5
  const roster = await Effect.runPromise(fleet.roster);
  const matches = roster.documents.filter((doc) =>
    typeof target === "string"
      ? doc.act.key === target
      : doc.act.key === target.key &&
        sameOpenFence(doc.act.fence, target.fence) &&
        (target.session === undefined || doc.sessionId === target.session),
  );
  if (matches.length === 0) {
    throw refused(
      typeof target === "string"
        ? "The admitted document is absent"
        : "The admitted document row is absent",
      "stale-fence",
    );
  }
  if (matches.length > 1) {
    throw refused(
      "Multiple open Revit documents match this key; specify session and fence.",
      "ambiguous",
    );
  }
  const doc = matches[0]!;
  const session = roster.sessions.find((s) => s.sessionId === doc.sessionId);
  if (!session)
    throw refused("The session holding this document is no longer connected", "stale-fence");
  return {
    sessionId: session.sessionId,
    sdkSessionId: session.sdkSessionId,
    processId: session.process.id,
    processStartUtcUnixMs: session.process.startUtcUnixMs,
    year: session.year,
    document: doc,
  };
}

/** The session that holds this key, checked against the document kind and the admitted process. */
export async function currentDocument(
  fleet: Pick<RevitFleet["Service"], "roster">,
  target: DocumentSelection,
  requiredKind: boolean | "project",
  process?: NativeProcess,
): Promise<ResolvedDocumentSession> {
  const resolved = await matchDocument(fleet, target);
  const isFamily = resolved.document.isFamilyDocument;
  if (
    (requiredKind === true && isFamily === false) ||
    (requiredKind === "project" && isFamily === true) ||
    (process &&
      (resolved.processId !== process.pid ||
        resolved.processStartUtcUnixMs !== Date.parse(process.processStartUtc)))
  ) {
    throw refused("The exact admitted document lifetime/process is no longer available");
  }
  return resolved;
}

export async function lifetime(
  fleet: Pick<RevitFleet["Service"], "roster">,
  target: DocumentSelection,
  requiredKind: boolean | "project",
): Promise<{ readonly session: ResolvedDocumentSession; readonly process: NativeProcess }> {
  const session = await currentDocument(fleet, target, requiredKind);
  if (!session.processId || session.processStartUtcUnixMs == null)
    throw refused("Original process identity unavailable");
  const process = await readOriginalProcess(session.processId, session.processStartUtcUnixMs);
  return { session: await currentDocument(fleet, target, requiredKind, process), process };
}
