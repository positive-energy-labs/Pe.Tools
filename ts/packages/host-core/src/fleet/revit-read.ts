import {
  feedDep,
  sameOpenFence,
  documentKeySchema,
  type ExecutionTarget,
  type NativeReadOutput,
  type NativeValue,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import type { CatalogReadKey } from "@pe/host-contracts/agent/handle";
import { hostOpSafety } from "@pe/host-contracts/generated";
import { Effect, Layer, RcMap } from "effect";
import { RequestIdentity, type RevitSessionRef } from "../ports.ts";
import {
  FeedDeps,
  Refused,
  RevitFleet,
  RevitRead,
  type Attempt,
  type Dispatched,
  type FleetDocument,
  type FleetRoster,
  type RevitReadArgs,
} from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { acceptsReportedOpening } from "./wire.ts";

export function documentFreshnessVersion(doc: FleetDocument): string {
  const { incarnationId, openId, keyEpoch } = doc.act.fence;
  return `doc:${incarnationId}:${openId}:${keyEpoch}:${doc.changeRevision}`;
}

export function sessionFreshnessVersion(session: RevitSessionRef): string {
  return `session:${session.sessionId}:${session.process.instanceId}:${session.process.id}:${session.process.startUtcUnixMs}`;
}

const refused = (problem: RefusalCode, message: string, status = 409) =>
  new Refused({
    next:
      problem === "document-closed"
        ? { kind: "use", target: "ts:@positive-energy/sdk-client#RevitAgentClient.openDocument" }
        : problem === "ambiguous" ||
            problem === "session-required" ||
            problem === "no-revit-session"
          ? { kind: "use", target: "ts:@positive-energy/sdk-client#RevitAgentClient.listSessions" }
          : { kind: "again" },
    problem,
    message,
    status,
  });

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
    const candidates = roster.documents.filter(
      (doc) => doc.act.key === documentKey && sessions.some((s) => s.sessionId === doc.sessionId),
    );
    if (!candidates.length)
      return refused(
        "document-closed",
        "That document is not open in Revit. Call find for the documents open now, or open it with openDocument.",
      );
    if (policy !== "lookup" && candidates.length > 1)
      return refused(
        "ambiguous",
        "That document is open more than once in Revit. Pass its session from find with documentKey to choose one.",
      );
    const matches = documentFence
      ? candidates.filter((doc) => sameOpenFence(doc.act.fence, documentFence))
      : candidates;
    if (!matches.length)
      return refused("stale-fence", "The document opening changed before read admission.");
    if (matches.length > 1)
      return refused(
        "ambiguous",
        "That document is open more than once in Revit. Pass its session from find with documentKey to choose one.",
      );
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

export function executionTargetScope(target?: ExecutionTarget): HostSessionScope {
  switch (target?.kind) {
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
    case undefined:
      return {};
  }
}

type ReadAttempt = Omit<Attempt, "requestId" | "intentSha">;
type SharedRead = ReadAttempt & { version: string; connection?: string };

const readIntentSha = (read: ReadAttempt, native: boolean, caller?: string) =>
  sha256Hex(
    JSON.stringify({
      ...(caller !== undefined && { caller }),
      sessionId: read.sessionId,
      key: read.key,
      ...(native ? { request: read.body } : { body: read.body }),
      target: read.target,
      ...(read.via !== null && { via: read.via }),
    }),
  );

export const dispatchRead = Effect.fn("Fleet.dispatchRead")(function* (
  fleet: RevitFleet["Service"],
  scope: HostSessionScope,
  key: string,
  input: unknown,
  via: string | null,
  origin: { caller: string; shared?: RcMap.RcMap<SharedRead, Dispatched> } | { requestId?: string },
) {
  const native = "caller" in origin;
  const resolved = resolveRoster(yield* fleet.roster, scope, native ? "native" : "command");
  if (resolved instanceof Refused) return yield* resolved;
  const { sessionId, document, session } = resolved;
  const target = document?.act ?? null;
  const version = document ? documentFreshnessVersion(document) : sessionFreshnessVersion(session);
  const body = input ?? {};
  const read = {
    sessionId,
    key,
    body,
    target,
    via,
    ...(native && document && { snapshotRevision: document.changeRevision }),
  };
  const connection = document?.connection;
  const dispatched = yield* native && origin.shared && (!document || connection !== undefined)
    ? Effect.scoped(RcMap.get(origin.shared, { ...read, version, connection }))
    : fleet.dispatch({
        requestId: (!native ? origin.requestId : undefined) ?? crypto.randomUUID(),
        intentSha: readIntentSha(read, native, native ? origin.caller : undefined),
        ...read,
      });
  const result = dispatched.outcome;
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
    return yield* refused(`${native ? "native" : "step"}.${result.kind}`, message, status);
  }
  if (target && scope.documentFence && !acceptsReportedOpening(target, dispatched))
    return yield* refused(
      "stale-fence",
      "The native read did not confirm the requested document opening.",
    );
  return { body: result.result, version };
});

export const revitReadLayer: Layer.Layer<RevitRead, never, RevitFleet> = Layer.effect(
  RevitRead,
  Effect.gen(function* () {
    const fleet = yield* RevitFleet;
    const shared = yield* RcMap.make({
      lookup: ({ version: _, connection: __, ...read }: SharedRead) =>
        fleet.dispatch({
          requestId: crypto.randomUUID(),
          intentSha: readIntentSha(read, true),
          ...read,
        }),
    });

    const documents = Effect.gen(function* () {
      const deps = yield* FeedDeps;
      yield* deps.record(feedDep.inventory);
      const roster = yield* fleet.roster;
      return roster.documents;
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
          next: { kind: "again" },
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
        executionTargetScope(args.target),
        key,
        args.request,
        args.via,
        {
          caller: identity.caller.kind,
          ...(args.share && safety.effect === "Read" && { shared }),
        },
      );
      return { body: body as NativeReadOutput<K>, version: args.version ?? version };
    });

    return RevitRead.of({ native, documents });
  }),
);
