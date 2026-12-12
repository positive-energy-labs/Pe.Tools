import { z } from "zod";
import { Context, Effect, Layer, Schema, Stream } from "effect";
import {
  addressSchema,
  documentActTargetSchema,
  documentKeySchema,
  openFenceSchema,
  sdkSessionTargetSchema,
  type Address,
  type DocumentKey,
  type DocumentLineageEvent,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { canonicalJson } from "@pe/host-internal/native-read";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_SDK_SESSION_HEADER,
  bridgeSessionsListSchema,
  type BridgeSessionsListData,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";
import { RevitFleet, type FleetRoster } from "@pe/host-core";
import { matchRosterDocument } from "@pe/host-internal/target-homes";
import { listBridgeSessions } from "./local-ops.ts";
import type { DoorFailure, RequestIdentity } from "@pe/host-internal/request-contracts";
import type { HostFacts } from "./host-facts.ts";
import type { ShellRoster, ShellState } from "./shell-state.ts";
import { SaveAsOccupied, type RouteWorkspace } from "@pe/runtime";
import { InvalidRead } from "@pe/host-internal/read-errors";
import {
  captureSelector,
  replaySelector,
  type RecordingReader,
  type RecordingWriter,
  type SelectRecorded,
  type Selection,
  type TakingObserver,
} from "@pe/host-internal/input-recording";

export const HOST_RPC_DOCUMENT_FENCE_HEADER = "x-pe-document-fence";

/** Decode explicit session/document scope headers sent by the UI, CLI, or a Page. */
export function readSessionScope(headers: Record<string, string | undefined>): HostSessionScope {
  const raw = headers[HOST_RPC_SDK_SESSION_HEADER];
  const key = headers[HOST_RPC_DOCUMENT_KEY_HEADER];
  const fence = headers[HOST_RPC_DOCUMENT_FENCE_HEADER];
  if (key !== undefined && !key) throw Error("Pass one document key");
  return {
    ...(key === undefined ? {} : { documentKey: decodeURIComponent(key) }),
    ...(fence === undefined
      ? {}
      : {
          documentFence: documentActTargetSchema.parse({
            key: key && decodeURIComponent(key),
            fence: JSON.parse(decodeURIComponent(fence)),
          }).fence,
        }),
    ...(raw === undefined ? {} : { session: sdkSessionTargetSchema.parse(JSON.parse(raw)) }),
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
  const lineage: readonly DocumentLineageEvent[] = [];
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

type Read<A> = Effect.Effect<A, DoorFailure, RequestIdentity>;
interface Inventory {
  readonly list: () => Read<BridgeSessionsListData>;
  readonly subscribe: (notify: () => void) => () => void;
  readonly attachment: (id: string) => Read<{ readonly sessionId: string }>;
  readonly session: (scope: HostSessionScope) => Read<{ readonly sessionId: string }>;
  readonly document: (key: DocumentKey, session?: string) => Read<DocumentRow>;
}

const sessionCodec = Schema.Struct({ sessionId: Schema.String });
const rowCodec = Schema.declare((u): u is DocumentRow => documentRowSchema.safeParse(u).success);
const selector = (name: Exclude<keyof Inventory, "subscribe">, args: Schema.Json): Selection => {
  const scope = canonicalJson([name, args]);
  return { input: { kind: "document", scope }, scope, op: `inventory.${name}` };
};
const inventorySelectors = (
  select: SelectRecorded<RequestIdentity>,
  live?: Inventory,
): Inventory => {
  const owner = () => {
    if (!live) throw Error("Recorded inventory cannot use the live owner");
    return live;
  };
  return {
    list: () =>
      select(
        () => selector("list", null),
        bridgeSessionsListSchema,
        () => owner().list(),
      ),
    subscribe: live?.subscribe ?? (() => () => {}),
    attachment: (id) =>
      select(
        () => selector("attachment", id),
        sessionCodec,
        () => owner().attachment(id),
      ),
    session: (scope) =>
      select(
        () => selector("session", scope),
        sessionCodec,
        () => owner().session(scope),
      ),
    document: (ref, session) =>
      select(
        () => selector("document", session === undefined ? ref : [ref, session]),
        rowCodec,
        () => owner().document(ref, session),
      ),
  };
};

function resolveSessionInRoster(
  roster: FleetRoster,
  scope: HostSessionScope,
): Effect.Effect<{ readonly sessionId: string }, InvalidRead> {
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
    return Effect.succeed({ sessionId: doc.sessionId });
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

export class HostSessionInventory extends Context.Service<HostSessionInventory, Inventory>()(
  "pe/HostSessionInventory",
) {
  static readonly layer = Layer.effect(
    HostSessionInventory,
    Effect.gen(function* () {
      const fleet = yield* RevitFleet;
      const listeners = new Set<() => void>();
      yield* Effect.forkScoped(
        Stream.runForEach(fleet.events, () =>
          Effect.sync(() => {
            for (const notify of listeners) notify();
          }),
        ).pipe(Effect.ignore),
      );
      return {
        list: () => listBridgeSessions(fleet.roster),
        subscribe: (notify) => {
          listeners.add(notify);
          return () => {
            listeners.delete(notify);
          };
        },
        attachment: (id) =>
          fleet.roster.pipe(
            Effect.flatMap((roster) => {
              let matches = roster.sessions.filter(
                (s) => s.sessionId === id || s.sdkSessionId === id,
              );
              if (matches.length === 0) {
                matches = roster.sessions.filter((s) => String(s.year) === id);
              }
              if (matches.length === 1) return Effect.succeed({ sessionId: matches[0]!.sessionId });
              return Effect.fail(
                new InvalidRead({
                  message:
                    matches.length > 1
                      ? `Attachment '${id}' matches more than one Revit session.`
                      : `No connected Revit session matches '${id}'.`,
                  status: matches.length > 1 ? 409 : 503,
                  problem: matches.length > 1 ? "session-ambiguous" : "no-revit-session",
                }),
              );
            }),
          ),
        session: (scope) =>
          fleet.roster.pipe(Effect.flatMap((roster) => resolveSessionInRoster(roster, scope))),
        document: (ref, named) =>
          fleet.roster.pipe(
            Effect.flatMap((roster) => {
              const open = matchRosterDocument(
                named === undefined
                  ? roster.documents
                  : roster.documents.filter(({ sessionId }) => sessionId === named),
                ref,
              );
              return open
                ? Effect.succeed({
                    key: ref,
                    session: open.sessionId,
                    fence: open.act.fence,
                    address: null,
                    projectHome: open.projectHome ?? null,
                  })
                : Effect.fail(
                    new InvalidRead({
                      message: "Sheet Work target is no longer open",
                      status: 409,
                      problem: "target.closed",
                    }),
                  );
            }),
          ),
      } satisfies Inventory;
    }),
  );
  static readonly capturing = (writer: RecordingWriter, observed?: TakingObserver) =>
    Layer.effect(
      HostSessionInventory,
      Effect.map(Effect.service(HostSessionInventory), (live) => {
        const capture = captureSelector(writer, observed);
        return inventorySelectors(
          (sel, codec, read) =>
            Effect.flatMap(Effect.context<RequestIdentity>(), (context) =>
              capture(sel, codec, () => Effect.provide(read(), context)),
            ),
          live,
        );
      }),
    );
  static readonly recorded = (
    reader: RecordingReader,
    bindings: ReadonlyMap<string, string> = new Map(),
  ) =>
    Layer.succeed(
      HostSessionInventory,
      inventorySelectors(replaySelector<RequestIdentity>(reader, bindings)),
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
