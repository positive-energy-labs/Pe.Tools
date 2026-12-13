import { z } from "zod";
import { Effect, Stream } from "effect";
import {
  addressSchema,
  documentActTargetSchema,
  documentKeySchema,
  openFenceSchema,
  sdkSessionTargetSchema,
  sdkSessionSelectionSchema,
  type ExecutionTarget,
  type Address,
  type DocumentKey,
  type DocumentLineageEvent,
  type OpenFence,
} from "@pe/host-contracts/agent";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_SDK_SESSION_HEADER,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";
import { RevitFleet, type FleetRoster } from "@pe/host-core";
import { matchRosterDocument, type TargetDocumentRow } from "@pe/host-internal/target-homes";
import { listBridgeSessions } from "./local-ops.ts";
import type { HostFacts } from "./host-facts.ts";
import type { ShellRoster, ShellState } from "./shell-state.ts";
import { SaveAsOccupied, type RouteWorkspace } from "@pe/runtime";
import { InvalidRead } from "./http-problems.ts";

export const HOST_RPC_DOCUMENT_FENCE_HEADER = "x-pe-document-fence";

type TargetHeaders = Readonly<Record<string, string | undefined>>;
const decodeKey = (raw: string) => documentKeySchema.parse(decodeURIComponent(raw));
const decodeFence = (raw: string) => JSON.parse(decodeURIComponent(raw));
const decodeSdk = (raw: string) => JSON.parse(raw);

/** Native execution has a single target. An exact document or attachment takes precedence over SDK selection. */
export function readExecutionTarget(
  headers: TargetHeaders,
  fence?: string,
): ExecutionTarget | undefined {
  const key = headers[HOST_RPC_DOCUMENT_KEY_HEADER];
  const session = headers[HOST_RPC_BRIDGE_SESSION_HEADER]?.trim();
  if (key)
    return {
      kind: "document",
      key: decodeKey(key),
      ...(session && { session }),
      ...(fence !== undefined && { fence: openFenceSchema.parse(decodeFence(fence)) }),
    };
  if (session) return { kind: "session", session };
  const sdk = headers[HOST_RPC_SDK_SESSION_HEADER];
  return sdk
    ? { kind: "sdk-session", selection: sdkSessionSelectionSchema.parse(decodeSdk(sdk)) }
    : undefined;
}

/** Decode explicit session/document scope headers sent by the UI, CLI, or a Page. */
export function readSessionScope(headers: TargetHeaders): HostSessionScope {
  const raw = headers[HOST_RPC_SDK_SESSION_HEADER];
  const rawKey = headers[HOST_RPC_DOCUMENT_KEY_HEADER];
  const key = rawKey === undefined ? undefined : decodeKey(rawKey);
  const fence = headers[HOST_RPC_DOCUMENT_FENCE_HEADER];
  return {
    ...(key === undefined ? {} : { documentKey: key }),
    ...(fence === undefined
      ? {}
      : {
          documentFence: documentActTargetSchema.parse({
            key,
            fence: decodeFence(fence),
          }).fence,
        }),
    ...(raw === undefined ? {} : { session: sdkSessionTargetSchema.parse(decodeSdk(raw)) }),
    ...(headers[HOST_RPC_BRIDGE_SESSION_HEADER] === undefined
      ? {}
      : { bridgeSessionId: headers[HOST_RPC_BRIDGE_SESSION_HEADER] }),
  };
}

/** Translate the SDK roster and lineage from a `@pe/host-core` `FleetRoster` snapshot. */
const shellRoster = Effect.fnUntraced(function* (roster: FleetRoster) {
  const sessions = yield* listBridgeSessions(Effect.succeed(roster));
  const documents = roster.documents.map((doc) => ({
    key: doc.act.key,
    fence: doc.act.fence as OpenFence | null,
  }));
  const lineage: readonly DocumentLineageEvent[] = roster.lineage ?? [];
  return { documents, sessions, lineage } satisfies ShellRoster;
});

export function lineageWorkMoves(
  applications: readonly DocumentLineageEvent[],
): Parameters<RouteWorkspace["applyDocumentLineage"]>[0] {
  return applications.map((event) => {
    if (
      !event.fromFence ||
      !event.toFence ||
      event.fromFence.incarnationId !== event.incarnationId ||
      event.toFence.incarnationId !== event.incarnationId ||
      event.fromFence.openId !== event.toFence.openId ||
      event.fromFence.keyEpoch >= event.toFence.keyEpoch
    )
      throw Error("Save As lineage lacks an attested destination lifetime");
    return { id: `${event.lineageId}#${event.seq}`, from: event.fromKey, to: event.toKey };
  });
}

export interface DocumentRow {
  readonly key: DocumentKey;
  readonly session: string;
  readonly fence: OpenFence | null;
  readonly address: Address | null;
  readonly projectHome?: string | null;
}

export const documentRowSchema = z.object({
  key: documentKeySchema,
  session: z.string(),
  fence: openFenceSchema.nullable(),
  address: addressSchema.nullable(),
  projectHome: z.string().nullable().optional(),
});

export function resolveSessionInRoster(
  roster: FleetRoster,
  scope: HostSessionScope,
): Effect.Effect<
  { readonly sessionId: string; readonly document?: TargetDocumentRow },
  InvalidRead
> {
  if (!scope.bridgeSessionId && !scope.documentKey && !scope.session) {
    return Effect.fail(
      new InvalidRead({
        message:
          "session-required: name the Revit session (bridge session id, SDK session, or document key); the host never picks one for you",
        status: 409,
        problem: "session-required",
      }),
    );
  }
  let candidates = roster.sessions;
  if (scope.bridgeSessionId) {
    candidates = candidates.filter((s) => s.sessionId === scope.bridgeSessionId);
  }
  if (scope.session) {
    const sdk = scope.session;
    candidates = candidates.filter((s) =>
      "id" in sdk
        ? sdk.id === s.sdkSessionId
        : "pid" in sdk
          ? sdk.pid === s.process.id
          : sdk.session === s.sdkSessionId &&
            sdk.processIncarnation.pid === s.process.id &&
            sdk.processIncarnation.startedAt === s.process.startUtcUnixMs,
    );
  }
  if (scope.documentKey) {
    const key = documentKeySchema.safeParse(scope.documentKey).data;
    if (!key) {
      return Effect.fail(
        new InvalidRead({
          message: "Invalid document key",
          status: 400,
          problem: "invalid-document-key",
        }),
      );
    }
    const allowed = new Set(candidates.map((s) => s.sessionId));
    const doc = matchRosterDocument(
      roster.documents.filter((d) => allowed.has(d.sessionId)),
      key,
      scope.documentFence,
    );
    if (!doc) {
      return Effect.fail(
        new InvalidRead({
          message: "No connected Revit session holds the requested document",
          status: 409,
          problem: "target.closed",
        }),
      );
    }
    return Effect.succeed({ sessionId: doc.sessionId, document: doc });
  }
  if (candidates.length === 1) return Effect.succeed({ sessionId: candidates[0]!.sessionId });
  return Effect.fail(
    new InvalidRead({
      message:
        candidates.length > 1
          ? "Session selector matches more than one Revit session."
          : "No connected Revit session matches the requested selector.",
      status: candidates.length > 1 ? 409 : 503,
      problem: candidates.length > 1 ? "session-ambiguous" : "no-revit-session",
    }),
  );
}

/** Fleet arrivals and document lineage advance the same shell inventory. */
export const bindShellInventory = Effect.fn("ShellInventory.bind")(function* (
  fleet: RevitFleet["Service"],
  shell: ShellState,
  inventoryInput: { current?: object; committed?: object },
  applyLineage: (
    moves: ReturnType<typeof lineageWorkMoves>,
    commit: Parameters<NonNullable<Parameters<ShellState["ingest"]>[1]>>[1],
  ) => ReturnType<RouteWorkspace["applyDocumentLineage"]>,
  log?: HostFacts,
) {
  let rollover = false;
  let observed = new Map<string, DocumentKey>();
  let knownSessions = new Set<string>();
  const recordDocuments = async ({ documents }: ShellRoster) => {
    if (!log) return;
    const events: Parameters<HostFacts["appendAll"]>[0][number][] = [];
    const current = new Map(
      documents.flatMap(({ fence, key }) =>
        fence ? [[JSON.stringify([fence.incarnationId, fence.openId]), key] as const] : [],
      ),
    );
    for (const [lifetime, document] of current) {
      const prior = observed.get(lifetime);
      if (prior === document) continue;
      events.push({
        kind: "document-lifecycle",
        action: prior ? "document-moved" : "document-opened",
        document: prior ?? document,
        next: document,
        lifetime,
      });
    }
    for (const [lifetime, document] of observed)
      if (!current.has(lifetime))
        events.push({
          kind: "document-lifecycle",
          action: "document-closed",
          document,
          next: null,
          lifetime,
        });
    await log.appendAll(events);
    observed = current;
  };
  const refresh = (roll: boolean) =>
    Effect.suspend(() => {
      rollover ||= roll;
      const sampled = inventoryInput.current;
      return fleet.roster.pipe(
        Effect.flatMap(shellRoster),
        Effect.flatMap((snapshot) =>
          Effect.tryPromise({
            try: async () => {
              if (sampled !== inventoryInput.current) return;
              const previous = inventoryInput.committed;
              inventoryInput.committed = sampled;
              try {
                await shell.ingest(
                  snapshot,
                  (applications, finish) => {
                    inventoryInput.committed = previous;
                    const moves = lineageWorkMoves(applications);
                    return applyLineage(moves, () => {
                      inventoryInput.committed = sampled;
                      finish();
                    });
                  },
                  rollover,
                );
                rollover = false;
              } catch (error) {
                inventoryInput.committed = previous;
                throw error;
              }
              await recordDocuments(snapshot);
            },
            catch: (error) =>
              error instanceof SaveAsOccupied
                ? error
                : Error("Could not commit document inventory"),
          }),
        ),
        Effect.match({
          onSuccess: () => {},
          onFailure: (error) =>
            shell.update({ Inventory: { kind: "failure", error: String(error) } }),
        }),
      );
    });
  yield* refresh(false);
  yield* Effect.forkScoped(
    Stream.runForEach(fleet.events, (event) => {
      if (event.type === "document-changed") return Effect.void;
      inventoryInput.current = event;
      if (event.type === "session-ended") {
        knownSessions.delete(event.sessionId);
        return refresh(true);
      }
      const nextSessions = new Set(event.roster.sessions.map((s) => s.sessionId));
      const membershipChanged =
        nextSessions.size !== knownSessions.size ||
        [...nextSessions].some((id) => !knownSessions.has(id));
      knownSessions = nextSessions;
      return refresh(membershipChanged);
    }).pipe(Effect.ignore),
  );
});
