/**
 * Desktop host command helpers over `@pe/host-core`'s `RevitFleet` and `RevitRead`.
 * Replaces deleted `bridge.ts`, `sdk-session.ts`, `document-lifetime.ts`, and `@pe/host-internal/dispatch`.
 */
import {
  sameOpenFence,
  type ActionReceipt,
  type DocumentActTarget,
  type DocumentKey,
  type NativeProcess,
  type OpenFence,
} from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import type { FleetDocument, FleetRoster, RevitFleet, RevitSessionRef } from "@pe/host-core";
import {
  fleetRosterRow,
  io,
  nativeStep,
  refused,
  StepFailure,
  type CommandFleet,
} from "@pe/host-internal/product";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { Clock, Effect } from "effect";
import { assertFresh, type DocumentMarks } from "./document-marks.ts";

export type DocumentSelection = DocumentKey | (DocumentActTarget & { session?: string });

/** Provenance grants only the Internal leaves its owner declares in the catalog. */
export function commandLeafRefusal(
  operationKey: string,
  command: string | undefined,
): string | null {
  const leaf = linkedCatalog().entries.get(operationKey);
  if (!leaf?.internal) return null;
  const owner =
    command &&
    linkedCatalog().entries.get(command.startsWith("route:") ? command : `command:${command}`);
  return owner &&
    owner.uses.some((use) => (typeof use === "string" ? use : use.key) === operationKey)
    ? null
    : `Command '${command ?? "(none)"}' does not declare Internal leaf '${operationKey}'`;
}

/** Command failed after partial side effects landed (preserved for cleanup/recovery). */
export class ActionIncomplete extends Error {
  constructor(
    message: string,
    readonly result: unknown,
  ) {
    super(message);
  }
}

export type DispatchFailure =
  | Pick<
      Extract<ActionReceipt, { state: "failed" }>,
      "state" | "error" | "status" | "nativeOutcome" | "issues" | "notDispatched" | "evidence"
    >
  | Pick<
      Extract<ActionReceipt, { state: "unknown" }>,
      "state" | "error" | "status" | "nativeOutcome" | "issues" | "evidence"
    >
  | Pick<
      Extract<ActionReceipt, { state: "cancelled" }>,
      "state" | "error" | "status" | "notDispatched"
    >;

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === "string" ? error : String(error);

/** Maps a post-reply check throw onto a settled step failure shape, retaining the native result. */
export const checkFailure = (error: unknown, result: unknown): DispatchFailure => {
  if (error instanceof StepFailure && error.outcome !== "refused" && error.outcome !== "unknown") {
    if (error.outcome === "cancelled") {
      return { state: "cancelled", error: error.message, status: error.status };
    }
    return {
      state: "failed",
      error: error.message,
      status: error.status,
      ...(error.details?.nativeOutcome ? { nativeOutcome: error.details.nativeOutcome } : {}),
      ...(error.details?.issues ? { issues: error.details.issues } : {}),
      evidence: { result: structuredClone(error.result ?? result) },
    };
  }
  return {
    state: "failed",
    error: messageOf(error),
    status: error instanceof StepFailure && error.outcome === "unknown" ? error.status : 409,
    evidence: { result: structuredClone(result) },
  };
};

/** Project a `RevitSessionRef` onto the contract `NativeProcess` identity. */
function processOfSession(session: RevitSessionRef): NativeProcess {
  return {
    pid: session.process.id,
    processStartUtc: new Date(session.process.startUtcUnixMs).toISOString(),
    executable: "Revit.exe",
  };
}

/** Find the unique open document row for `key` (optionally constrained to `session`/`fence`). */
export function fleetOpenAct(
  roster: FleetRoster,
  key: DocumentKey,
  session?: string,
): DocumentActTarget | null {
  return fleetRosterRow(roster, key, undefined, session)?.act ?? null;
}

export interface ResolvedFleetSession {
  readonly session: RevitSessionRef;
  readonly sessionId: string;
  readonly processId: number;
  readonly processStartUtcUnixMs: number;
  readonly sdkSessionId: string | null;
  readonly document?: DocumentActTarget;
  readonly fleetDocument?: FleetDocument;
  readonly documents: ReadonlyArray<FleetDocument>;
}

/** Resolve one connected `RevitFleet` session by session id, sdk session id, or document scope. */
export const fleetResolveSession = (
  fleet: Pick<RevitFleet["Service"], "roster">,
  selector: { readonly session?: string; readonly sdkSession?: string } | HostSessionScope,
): Effect.Effect<ResolvedFleetSession, Error> =>
  Effect.gen(function* () {
    const roster = yield* fleet.roster;

    if ("documentKey" in selector && selector.documentKey) {
      const bridgeId = selector.bridgeSessionId;
      const matches = roster.documents.filter(
        (doc) =>
          doc.act.key === selector.documentKey &&
          (bridgeId === undefined || doc.sessionId === bridgeId) &&
          (!selector.documentFence || sameOpenFence(doc.act.fence, selector.documentFence)),
      );
      if (matches.length === 0)
        return yield* Effect.fail(
          refused("No connected Revit session holds this document.", "document-closed"),
        );
      if (matches.length > 1)
        return yield* Effect.fail(
          refused("More than one connected Revit session holds this document.", "ambiguous"),
        );
      const doc = matches[0]!;
      const session = roster.sessions.find((s) => s.sessionId === doc.sessionId);
      if (!session)
        return yield* Effect.fail(refused("Session for document is disconnected.", "disconnected"));
      return {
        session,
        sessionId: session.sessionId,
        processId: session.process.id,
        processStartUtcUnixMs: session.process.startUtcUnixMs,
        sdkSessionId: session.sdkSessionId,
        document: doc.act,
        fleetDocument: doc,
        documents: roster.documents.filter((d) => d.sessionId === session.sessionId),
      };
    }

    const sdkId = "sdkSession" in selector ? selector.sdkSession : undefined;
    const wantedSession =
      "bridgeSessionId" in selector && selector.bridgeSessionId
        ? selector.bridgeSessionId
        : "session" in selector && typeof selector.session === "string"
          ? selector.session
          : undefined;
    const scopeSession =
      "session" in selector && selector.session && typeof selector.session === "object"
        ? selector.session
        : undefined;

    let matches = roster.sessions;
    if (sdkId !== undefined) {
      matches = matches.filter((s) => s.sdkSessionId === sdkId);
    } else if (wantedSession !== undefined) {
      const byId = matches.filter((s) => s.sessionId === wantedSession);
      matches = byId.length ? byId : matches.filter((s) => s.sdkSessionId === wantedSession);
    } else if (scopeSession) {
      if ("id" in scopeSession) {
        matches = matches.filter(
          (s) => s.sdkSessionId === scopeSession.id || s.sessionId === scopeSession.id,
        );
      } else if ("pid" in scopeSession) {
        matches = matches.filter((s) => s.process.id === scopeSession.pid);
      } else if ("session" in scopeSession) {
        matches = matches.filter(
          (s) =>
            s.sessionId === scopeSession.session ||
            s.sdkSessionId === scopeSession.session ||
            s.process.id === scopeSession.processIncarnation.pid,
        );
      }
    }

    if (matches.length === 0)
      return yield* Effect.fail(
        refused("No matching connected Revit session.", "no-revit-session"),
      );
    if (matches.length > 1)
      return yield* Effect.fail(
        refused("Session selector matches more than one connected Revit session.", "ambiguous"),
      );
    const session = matches[0]!;
    return {
      session,
      sessionId: session.sessionId,
      processId: session.process.id,
      processStartUtcUnixMs: session.process.startUtcUnixMs,
      sdkSessionId: session.sdkSessionId,
      documents: roster.documents.filter((d) => d.sessionId === session.sessionId),
    };
  });

/** Verify the admitted document is still open on the expected fleet session, document kind, and process. */
export async function fleetCurrentDocument(
  fleet: Pick<CommandFleet, "roster">,
  target: DocumentSelection,
  requiredKind: boolean | "project",
  process?: NativeProcess,
): Promise<{
  readonly session: RevitSessionRef;
  readonly document: FleetDocument;
}> {
  // effect-edge: island, phase 5
  const roster = await Effect.runPromise(fleet.roster);
  const key = typeof target === "string" ? target : target.key;
  const fence = typeof target === "string" ? undefined : target.fence;
  const sessionFilter = typeof target === "string" ? undefined : target.session;
  const row = fleetRosterRow(roster, key, fence, sessionFilter);
  if (
    !row ||
    (requiredKind === true && row.isFamilyDocument !== true) ||
    (requiredKind === "project" && row.isFamilyDocument === true)
  ) {
    throw refused("The exact admitted document lifetime/process is no longer available");
  }
  const session = roster.sessions.find((s) => s.sessionId === row.sessionId);
  if (!session)
    throw refused("The exact admitted document lifetime/process is no longer available");
  if (
    process &&
    (session.process.id !== process.pid ||
      session.process.startUtcUnixMs !== Date.parse(process.processStartUtc))
  ) {
    throw refused("The exact admitted document lifetime/process is no longer available");
  }
  return { session, document: row };
}

/** Resolve one document's current fleet session, act, and process identity. */
export async function fleetLifetime(
  fleet: Pick<CommandFleet, "roster">,
  target: DocumentSelection,
  requiredKind: boolean | "project",
): Promise<{
  readonly session: RevitSessionRef;
  readonly document: FleetDocument;
  readonly act: DocumentActTarget;
  readonly process: NativeProcess;
}> {
  const { session, document } = await fleetCurrentDocument(fleet, target, requiredKind);
  const process = processOfSession(session);
  await fleetCurrentDocument(fleet, target, requiredKind, process);
  return { session, document, act: document.act, process };
}

/** Read-only dispatch through `RevitFleet.dispatch` (replaces deleted `readBridge`). */
export function readFleet<A = unknown>(
  fleet: CommandFleet,
  target: {
    readonly session?: string;
    readonly key: DocumentKey | null;
    readonly fence?: OpenFence;
  },
  key: string,
  input: unknown,
  requestId?: string,
): Effect.Effect<A, StepFailure> {
  return nativeStep<A>(
    fleet,
    {
      session: target.session,
      key: target.key,
      act: target.key && target.fence ? { key: target.key, fence: target.fence } : null,
    },
    key,
    input,
    requestId,
  );
}

/**
 * Fence each project-document read on the open lifetime, process, and document change mark.
 * Parameter Links captures, catalog Work, and sheet plans use the same checks.
 */
export const projectReader = Effect.fn("Project.reader")(function* (
  fleet: CommandFleet,
  selection: DocumentKey | DocumentActTarget,
  marks: DocumentMarks | undefined,
) {
  const target = typeof selection === "string" ? selection : selection.key;
  const { process } = yield* io(() => fleetLifetime(fleet, selection, "project"));
  const roster = yield* fleet.roster;
  // The exact open lifetime this reader started on; every fence below holds the document to it.
  const opened = typeof selection === "string" ? fleetOpenAct(roster, target) : selection;
  if (!opened) return yield* Effect.fail(refused("The document's open lifetime has no fence yet"));

  const capturedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
  const fence = async () => {
    await fleetCurrentDocument(fleet, opened, "project", process);
    assertFresh(marks!, target, capturedAt);
  };
  const read = Effect.fn("Project.read")(function* (key: string, input: unknown) {
    yield* io(fence);
    const result = yield* readFleet(
      fleet,
      typeof selection === "string" ? { key: target } : selection,
      key,
      input,
    );
    yield* io(fence);
    return result;
  });
  return { process, capturedAt, fence, read, lifetime: { key: opened.key, fence: opened.fence } };
});
