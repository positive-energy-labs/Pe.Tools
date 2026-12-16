/**
 * Desktop host command helpers over `@pe/host-core`'s `RevitFleet` and `RevitRead`.
 */
import {
  type DocumentActTarget,
  type DocumentKey,
  type NativeProcess,
  type OpenFence,
} from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  Refused,
  resolveRoster,
  dispatchRead,
  documentMarkOf,
  sameDocumentMark,
  type FleetDocument,
  type FleetRoster,
  type RevitFleet,
  type RevitSessionRef,
} from "@pe/host-core";
import { productRefusal, productTry } from "@pe/host-internal/product-command";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { Clock, Effect } from "effect";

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

/** Find the unique open document row in a `FleetRoster` matching `key` (and optional fence/session). */
export function fleetRosterRow(
  roster: FleetRoster,
  key: DocumentKey,
  fence?: OpenFence,
  session?: string,
): FleetDocument | undefined {
  const match = resolveRoster(roster, {
    documentKey: key,
    documentFence: fence,
    bridgeSessionId: session,
  });
  return match instanceof Refused ? undefined : match.document;
}

/** Project a `RevitSessionRef` onto the contract `NativeProcess` identity. */
function processOfSession(session: RevitSessionRef): NativeProcess {
  return {
    pid: session.process.id,
    processStartUtc: new Date(session.process.startUtcUnixMs).toISOString(),
    executable: "Revit.exe",
  };
}

export const fleetResolveSession = Effect.fn("Fleet.resolveSession")(function* (
  fleet: Pick<RevitFleet["Service"], "roster">,
  selector: HostSessionScope,
) {
  const roster = yield* fleet.roster;
  const result = resolveRoster(roster, selector);
  if (result instanceof Refused) return yield* result;
  const { session, sessionId, document } = result;
  return {
    sessionId,
    processId: session.process.id,
    processStartUtcUnixMs: session.process.startUtcUnixMs,
    document: document?.act,
    fleetDocument: document,
    documents: roster.documents.filter((doc) => doc.sessionId === sessionId),
  };
});

/** Verify the admitted document is still open on the expected fleet session, document kind, and process. */
export const fleetCurrentDocumentEffect = (
  fleet: Pick<RevitFleet["Service"], "roster">,
  target: DocumentSelection,
  requiredKind: boolean | "project",
  process?: NativeProcess,
): Effect.Effect<
  { readonly session: RevitSessionRef; readonly document: FleetDocument },
  Refused
> =>
  Effect.gen(function* () {
    const roster = yield* fleet.roster;
    const key = typeof target === "string" ? target : target.key;
    const fence = typeof target === "string" ? undefined : target.fence;
    const sessionFilter = typeof target === "string" ? undefined : target.session;
    const match = resolveRoster(roster, {
      documentKey: key,
      documentFence: fence,
      bridgeSessionId: sessionFilter,
    });
    const { document: row, session } = match instanceof Refused ? {} : match;
    if (
      !row ||
      !session ||
      (requiredKind === true && row.isFamilyDocument !== true) ||
      (requiredKind === "project" && row.isFamilyDocument === true) ||
      (process &&
        (session.process.id !== process.pid ||
          session.process.startUtcUnixMs !== Date.parse(process.processStartUtc)))
    ) {
      return yield* productRefusal(
        "The exact admitted document lifetime/process is no longer available",
      );
    }
    return { session, document: row };
  });

/** Promise wrapper for non-Effect callers/tests. */
export function fleetCurrentDocument(
  fleet: Pick<RevitFleet["Service"], "roster">,
  target: DocumentSelection,
  requiredKind: boolean | "project",
  process?: NativeProcess,
) {
  // effect-edge: island, phase 5
  return Effect.runPromise(fleetCurrentDocumentEffect(fleet, target, requiredKind, process));
}

/** Resolve one document's current fleet session, act, and process identity. */
export const fleetLifetimeEffect = (
  fleet: Pick<RevitFleet["Service"], "roster">,
  target: DocumentSelection,
  requiredKind: boolean | "project",
) =>
  Effect.gen(function* () {
    const { session, document } = yield* fleetCurrentDocumentEffect(fleet, target, requiredKind);
    const process = processOfSession(session);
    yield* fleetCurrentDocumentEffect(fleet, target, requiredKind, process);
    return { session, document, act: document.act, process };
  });

export function fleetLifetime(
  fleet: Pick<RevitFleet["Service"], "roster">,
  target: DocumentSelection,
  requiredKind: boolean | "project",
) {
  // effect-edge: island, phase 5
  return Effect.runPromise(fleetLifetimeEffect(fleet, target, requiredKind));
}

/** Read-only dispatch through `RevitFleet.dispatch` (forwarding `matched.act` on `target.key`, D-011). */
export const readFleet = <A = unknown>(
  fleet: RevitFleet["Service"],
  target: {
    readonly session?: string;
    readonly key?: DocumentKey | null;
    readonly fence?: OpenFence;
  },
  key: string,
  input: unknown,
  requestId?: string,
  via: string | null = null,
): Effect.Effect<A, Refused> =>
  dispatchRead(
    fleet,
    {
      bridgeSessionId: target.session,
      documentKey: target.key ?? undefined,
      documentFence: target.fence,
    },
    key,
    input,
    via,
    { requestId },
  ).pipe(Effect.map((result) => result.body as A));

/**
 * Fence each project-document read on the open lifetime, process, and document change mark.
 * Parameter Links captures, catalog Work, and sheet plans use the same checks.
 */
export const projectReader = Effect.fn("Project.reader")(function* (
  fleet: RevitFleet["Service"],
  selection: DocumentKey | DocumentActTarget,
) {
  const {
    process,
    act: opened,
    document,
  } = yield* fleetLifetimeEffect(fleet, selection, "project");
  const mark = yield* productTry("document.stale", () => documentMarkOf(document));
  const capturedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
  const fenceEffect = Effect.gen(function* () {
    const current = yield* fleetCurrentDocumentEffect(fleet, opened, "project", process);
    const latest = yield* productTry("document.stale", () => documentMarkOf(current.document));
    if (!sameDocumentMark(mark, latest))
      return yield* productRefusal(
        "The project changed during the read. Read again.",
        "document.stale",
      );
  });
  const read = Effect.fn("Project.read")(function* (key: string, input: unknown) {
    yield* fenceEffect;
    const result = yield* readFleet(fleet, opened, key, input);
    yield* fenceEffect;
    return result;
  });
  return {
    process,
    capturedAt,
    fence: () => Effect.runPromise(fenceEffect), // effect-edge: island, phase 5
    read,
    lifetime: { key: opened.key, fence: opened.fence },
  };
});
