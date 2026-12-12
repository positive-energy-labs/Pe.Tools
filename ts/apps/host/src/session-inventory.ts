import { z } from "zod";
import { Context, Effect, Layer, PubSub, Schema } from "effect";
import {
  addressSchema,
  documentKeySchema,
  documentLineageEventSchema,
  openFenceSchema,
  type Address,
  type DocumentKey,
  type DocumentLineageEvent,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { BridgeError } from "@pe/host-internal/dispatch";
import { canonicalJson } from "@pe/host-internal/native-read";
import {
  bridgeSessionsListSchema,
  type BridgeSessionsListData,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";
import { listBridgeSessions } from "./local-ops.ts";
import type { DoorFailure, RequestIdentity } from "@pe/host-internal/request-contracts";
import { RevitBridge, rosterRow, type BridgeSessionView } from "@pe/host-internal/bridge";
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
import { SdkSession } from "./sdk-session.ts";

const shellDocument = z.object({
  key: documentKeySchema,
  fence: openFenceSchema.nullish().transform((fence) => fence ?? null),
});
const lineageWire = documentLineageEventSchema.array();

/** Translate the SDK roster and lineage from the same bridge snapshot read. */
const shellRoster = Effect.fnUntraced(function* (snapshot: readonly BridgeSessionView[]) {
  const active = snapshot.filter((session) => session.connected);
  const sessions = yield* listBridgeSessions(Effect.succeed(active));
  const documents = active.flatMap(({ state }) =>
    (state?.openDocuments ?? []).flatMap((document) => {
      const decoded = shellDocument.safeParse(document);
      return decoded.success ? [decoded.data] : [];
    }),
  );
  const lineage = yield* Effect.try({
    try: () => active.flatMap(({ state }) => lineageWire.parse(state?.documentLineage ?? [])),
    catch: () =>
      new BridgeError("Document lineage snapshot does not decode", 502, { notDispatched: true }),
  });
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

export class HostSessionInventory extends Context.Service<HostSessionInventory, Inventory>()(
  "pe/HostSessionInventory",
) {
  static readonly layer = Layer.effect(
    HostSessionInventory,
    Effect.gen(function* () {
      const sdk = yield* SdkSession;
      const bridge = yield* RevitBridge;
      return {
        list: () => listBridgeSessions(bridge.list),
        subscribe: (notify) => bridge.subscribe(() => notify()),
        attachment: (id) =>
          sdk.resolveAttachment({ id }).pipe(Effect.map(({ sessionId }) => ({ sessionId }))),
        session: (scope) => sdk.resolve(scope).pipe(Effect.map(({ sessionId }) => ({ sessionId }))),
        document: (ref, named) =>
          bridge.list.pipe(
            Effect.mapError(
              (error) => new BridgeError(String(error), 503, { notDispatched: true }),
            ),
            Effect.flatMap((sessions) => {
              const open = rosterRow(
                named === undefined
                  ? sessions
                  : sessions.filter(({ sessionId }) => sessionId === named),
                ref,
              );
              return open
                ? Effect.succeed({
                    key: ref,
                    session: open.sessionId,
                    fence: openFenceSchema.safeParse(open.document.fence).data ?? null,
                    address: (open.document.address as Address | null | undefined) ?? null,
                    projectHome: open.document.projectHome ?? null,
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

/** Bridge arrivals and document lineage advance the same shell inventory. */
export const bindShellInventory = Effect.fn("ShellInventory.bind")(function* (
  bridge: RevitBridge["Service"],
  shell: ShellState,
  inventoryInput: { current?: object; committed?: object },
  applyLineage: (
    moves: ReturnType<typeof lineageWorkMoves>,
    commit: Parameters<NonNullable<Parameters<ShellState["ingest"]>[1]>>[1],
  ) => ReturnType<RouteWorkspace["applyDocumentLineage"]>,
  log: HostFacts,
) {
  const release = bridge.subscribe((event) => {
    if (event.kind !== "event") inventoryInput.current = event;
  });
  yield* Effect.addFinalizer(() => Effect.sync(release));
  let rollover = false;
  let observed = new Map<string, DocumentKey>();
  const recordDocuments = async ({ documents }: ShellRoster) => {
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
      return bridge.list.pipe(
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
  const events = yield* PubSub.subscribe(bridge.events);
  yield* refresh(false);
  yield* Effect.forkScoped(
    PubSub.take(events).pipe(
      Effect.flatMap((event) =>
        event.kind === "event"
          ? Effect.void
          : refresh(event.kind === "connected" || event.kind === "disconnected"),
      ),
      Effect.forever,
    ),
  );
});
