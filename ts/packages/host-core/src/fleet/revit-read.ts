import {
  feedDep,
  sameOpenFence,
  documentKeySchema,
  type ExecutionTarget,
  type NativeReadOutput,
  type NativeValue,
} from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import type { CatalogReadKey } from "@pe/host-contracts/agent/handle";
import { hostOpSafety } from "@pe/host-contracts/generated";
import { Context, Effect, Layer } from "effect";
import { RequestIdentity, type RevitSessionRef } from "../ports.ts";
import {
  FeedDeps,
  Refused,
  RevitFleet,
  RevitRead,
  type FleetDocument,
  type FleetRoster,
  type RevitReadArgs,
} from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { acceptsReportedOpening } from "./wire.ts";

/** Authoritative document freshness token from Revit's open fence + `DocumentChanged` revision. */
export function documentFreshnessVersion(doc: FleetDocument): string {
  const { incarnationId, openId, keyEpoch } = doc.act.fence;
  return `doc:${incarnationId}:${openId}:${keyEpoch}:${doc.changeRevision}`;
}

/** Authoritative session freshness token for session-only reads with no document target. */
export function sessionFreshnessVersion(session: RevitSessionRef): string {
  return `session:${session.sessionId}:${session.process.instanceId}:${session.process.id}:${session.process.startUtcUnixMs}`;
}

/** Roster refusals come before any dispatch; `dispatchRead` names the fact of each attempt. */
const refused = (
  problem: string,
  message: string,
  status = 409,
  dispatched: Refused["dispatched"] = "no",
) => new Refused({ problem, message, status, dispatched });

/** Intersect selectors on a single snapshot. Only internal reads may opt into the sole session. */
export function resolveRoster(
  roster: FleetRoster,
  scope: HostSessionScope,
  policy: "lookup" | "command" | "native" = "lookup",
) {
  const { bridgeSessionId, session: sdk, documentKey, documentFence } = scope;
  if (policy !== "command" && !bridgeSessionId && !sdk && !documentKey)
    return refused(
      "session-required",
      "session-required: name the Revit session (bridge session id, SDK session, or document key); the host never picks one for you",
    );
  const sessions = roster.sessions.filter((s) => {
    if (bridgeSessionId !== undefined && s.sessionId !== bridgeSessionId) return false;
    if (!sdk) return true;
    if ("id" in sdk) return sdk.id === s.sdkSessionId;
    if ("pid" in sdk) return sdk.pid === s.process.id;
    return (
      sdk.session === s.sdkSessionId &&
      sdk.processIncarnation.pid === s.process.id &&
      sdk.processIncarnation.startedAt === s.process.startUtcUnixMs
    );
  });
  let document: FleetDocument | undefined;
  if (documentKey !== undefined) {
    if (!documentKeySchema.safeParse(documentKey).success)
      return refused("invalid-document-key", "Invalid document key", 400);
    if (!bridgeSessionId && !sdk && sessions.length > 1 && !roster.complete)
      return refused(
        "document-inventory-incomplete",
        `Document lists across Revit sessions ${sessions.map((s) => s.sessionId).join(", ")} are incomplete. Retry after they arrive or specify a session.`,
      );
    // SCT-65/SCT-71: a sole visible session is the sole holder only once the fleet's document list is complete.
    if (!bridgeSessionId && !sdk && roster.discoveryIncomplete)
      return refused(
        "document-inventory-incomplete",
        "The host's list of open Revit documents is not complete yet, so another session may hold this document. Retry after the list completes or specify a session.",
      );
    const candidates = roster.documents.filter(
      (doc) => doc.act.key === documentKey && sessions.some((s) => s.sessionId === doc.sessionId),
    );
    if (!candidates.length)
      return refused("document-closed", "No connected Revit session holds the requested document");
    // A lookup can name a precise opening. Dispatch must reject a duplicate key before
    // using the fence to check that the unique candidate is still the admitted opening.
    if (policy !== "lookup" && candidates.length > 1)
      return refused("ambiguous", "More than one open Revit document holds this document key.");
    const matches = documentFence
      ? candidates.filter((doc) => sameOpenFence(doc.act.fence, documentFence))
      : candidates;
    if (!matches.length)
      return refused("stale-fence", "The document opening changed before read admission.");
    if (matches.length > 1)
      return refused("ambiguous", "More than one open Revit document holds this document key.");
    document = matches[0];
  } else if (sessions.length > 1)
    return refused("session-ambiguous", "Session selector matches more than one Revit session.");
  const session = document ? sessions.find((s) => s.sessionId === document.sessionId) : sessions[0];
  if (!session)
    return refused(
      "no-revit-session",
      "No connected Revit session matches the requested selector.",
      503,
    );
  return { session, sessionId: session.sessionId, document };
}

function scopeOf(target: ExecutionTarget): HostSessionScope {
  switch (target.kind) {
    case "document":
      return {
        documentKey: target.key,
        bridgeSessionId: target.session,
        documentFence: "fence" in target ? target.fence : undefined,
      };
    case "session":
      return { bridgeSessionId: target.session };
    case "sdk-session":
      return { session: target.selection };
    case "host":
      return {};
  }
}

// This symbol is private to the core. A JSON request cannot select transient evidence.
export const readTrace = Symbol("disposable read");
export const ReadTrace = Context.Reference<string | undefined>("pe/ReadTrace", {
  defaultValue: () => undefined,
});

/** Command leaves supply their own cancellation id. Public reads carry the caller into the intent. */
export const dispatchRead = Effect.fn("Fleet.dispatchRead")(function* (
  fleet: RevitFleet["Service"],
  scope: HostSessionScope,
  key: string,
  input: unknown,
  via: string | null,
  origin: { caller: string } | { requestId?: string },
) {
  const native = "caller" in origin;
  const resolved = resolveRoster(yield* fleet.roster, scope, native ? "native" : "command");
  if (resolved instanceof Refused) return yield* resolved;
  const { sessionId, document, session } = resolved;
  const target = document?.act ?? null;
  // Stamp before dispatch. A racing DocumentChanged must never label revision N as N+1.
  const version = document ? documentFreshnessVersion(document) : sessionFreshnessVersion(session);
  const body = input ?? {};
  const intentSha = sha256Hex(
    JSON.stringify({
      ...(native && { caller: origin.caller }),
      sessionId,
      key,
      ...(native ? { request: body } : { body }),
      target,
      ...(via !== null && { via }),
    }),
  );
  const requestId = (!native ? origin.requestId : undefined) ?? crypto.randomUUID();
  const trace = yield* ReadTrace;
  yield* Effect.annotateCurrentSpan({ requestId, intentSha, key, sessionId, trace });
  const dispatched = yield* fleet.dispatch({
    ...(trace && { [readTrace]: trace }),
    requestId,
    intentSha,
    sessionId,
    key,
    body,
    target,
    via,
  });
  const result = dispatched.outcome;
  if (dispatched.probeUnavailable && result.kind === "refused")
    return yield* refused("native.probe-unavailable", result.message, 409, "no");
  if (result.kind !== "succeeded") {
    const message =
      result.kind === "cancelled"
        ? native
          ? "Native read was cancelled."
          : "Operation cancelled."
        : result.message;
    const status =
      result.kind === "failed"
        ? result.status
        : result.kind === "cancelled"
          ? 499
          : result.kind === "refused"
            ? 409
            : 503;
    // The outcome is the dispatch fact: only `refused` and a pre-dispatch cancel prove it never ran.
    const sent =
      result.kind === "refused" || (result.kind === "cancelled" && result.notDispatched)
        ? "no"
        : result.kind === "unknown"
          ? "unknown"
          : "yes";
    return yield* refused(`${native ? "native" : "step"}.${result.kind}`, message, status, sent);
  }
  if (target && scope.documentFence && !acceptsReportedOpening(target, dispatched))
    return yield* refused(
      "stale-fence",
      "The native read did not confirm the requested document opening.",
      409,
      "yes",
    );
  return { body: result.result, version };
});

/**
 * Read-only face of `RevitFleet`, the sole Revit door inside `ReadR`.
 * Every call records its canonical `FeedDep` into `FeedDeps` before reading.
 */
export const revitReadLayer: Layer.Layer<RevitRead, never, RevitFleet> = Layer.effect(
  RevitRead,
  Effect.gen(function* () {
    const fleet = yield* RevitFleet;

    const roster = Effect.gen(function* () {
      yield* (yield* FeedDeps).record(feedDep.inventory);
      return yield* fleet.roster;
    });

    const native = Effect.fn("RevitRead.native")(function* <K extends CatalogReadKey>(
      key: K,
      args: RevitReadArgs<K>,
    ): Effect.fn.Return<NativeValue<K>, Refused, FeedDeps | RequestIdentity> {
      const deps = yield* FeedDeps;
      const identity = yield* RequestIdentity;

      const safety = hostOpSafety[key];
      if (!safety || (safety.effect !== "Read" && safety.effect !== "TransactRead")) {
        return yield* new Refused({
          problem: "read.intent",
          message: `Only declared native Reads can be admitted through RevitRead ('${key}').`,
          status: 409,
        });
      }

      if (args.target.kind === "document") {
        yield* deps.record(feedDep.document(args.target.key));
      } else {
        yield* deps.record(feedDep.inventory);
      }

      const { body, version } = yield* dispatchRead(
        fleet,
        scopeOf(args.target),
        key,
        args.request,
        args.via,
        { caller: identity.caller.kind },
      );
      return { body: body as NativeReadOutput<K>, version: args.version ?? version };
    });

    return RevitRead.of({ native, roster });
  }),
);
