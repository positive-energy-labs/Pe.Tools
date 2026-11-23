/**
 * The session inventory a reading consumes (ADR 0031 rule 1): the canonical attachment behind an id,
 * the exact attachment a reading scope names, and the open-document row a Work key binds. Live,
 * it is the SDK session service and the bridge list under the caller's own policy. Recorded, it is
 * historical identity only: nothing here mints a current session, a bridge or an attachment.
 */
import { z } from "zod";
import { Context, Effect, Layer, Schema } from "effect";
import {
  addressSchema,
  documentKeySchema,
  documentLineageEventSchema,
  openFenceSchema,
  documentRefSchema,
  type Address,
  type DocumentRef,
} from "@pe/agent-contracts";
import { BridgeError } from "@pe/host-internal/dispatch";
import { canonicalJson } from "@pe/host-internal/native-read";
import {
  bridgeSessionsListSchema,
  type BridgeSessionsListData,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";
import { listBridgeSessions } from "./local-ops.ts";
import type { DoorFailure, RequestIdentity } from "@pe/host-internal/request-contracts";
import { RevitBridge, type BridgeSessionView } from "@pe/host-internal/bridge";
import type { LineageApplication, ShellRoster } from "./shell-state.ts";
import type { RouteWorkspace } from "@pe/runtime";
import { InvalidRead } from "@pe/host-internal/read-errors";
import {
  captureInput,
  inputBindingKey,
  replayInput,
  type RecordedInput,
  type RecordingReader,
  type RecordingWriter,
  type TakingObserver,
} from "@pe/host-internal/input-recording";
import { SdkSession } from "./sdk-session.ts";

const shellDocument = z.object({ key: documentKeySchema, fence: openFenceSchema.nullish() });
const optionalFence = openFenceSchema.nullish().transform((value) => value ?? null);
const lineageWire = documentLineageEventSchema
  .unwrap()
  .extend({
    fromFence: optionalFence,
    toFence: optionalFence,
  })
  .array();

/** Translate the SDK roster and lineage from the same bridge snapshot read. */
export const shellRoster = Effect.fnUntraced(function* (snapshot: readonly BridgeSessionView[]) {
  const active = snapshot.filter((session) => session.connected);
  const sessions = yield* listBridgeSessions(Effect.succeed(active));
  const documents = active.flatMap(({ state, sessionId }) =>
    (state?.openDocuments ?? []).flatMap((document) => {
      const decoded = shellDocument.safeParse(document);
      if (!decoded.success) return [];
      return [
        {
          ...decoded.data,
          ...(sessionId && {
            binding: {
              address: addressSchema.safeParse(document.address).data ?? null,
              ref: { session: sessionId, openId: document.openId },
            },
          }),
        },
      ];
    }),
  );
  const lineage = yield* Effect.try({
    try: () =>
      active.flatMap(({ state }) =>
        state && "documentLineage" in state ? lineageWire.parse(state.documentLineage ?? []) : [],
      ),
    catch: () =>
      new BridgeError("Document lineage snapshot does not decode", 502, { notDispatched: true }),
  });
  return { documents, sessions, lineage } satisfies ShellRoster;
});

export function lineageWorkMoves(
  applications: readonly LineageApplication[],
): Parameters<RouteWorkspace["applyDocumentLineage"]>[0] {
  return applications.map(({ event, from, to }) => {
    if (
      !to ||
      !event.fromFence ||
      !event.toFence ||
      event.fromFence.incarnationId !== event.toFence.incarnationId ||
      event.fromFence.openId !== event.toFence.openId
    )
      throw Error("Save As lineage lacks an attested destination lifetime");
    const lifetime = {
      address: null,
      ref: { session: to.ref.session, openId: event.fromFence.openId },
    };
    return { from: from ? [from, lifetime] : [lifetime], to };
  });
}

export interface DocumentRow {
  readonly session: string;
  readonly openId: string;
  readonly address: Address | null;
  /** `data.path` of the document's project-home blob (homes freeze shape 4); absent or null names no project home. */
  readonly projectHome?: string | null;
}
type Read<A> = Effect.Effect<A, DoorFailure, RequestIdentity>;
interface Inventory {
  readonly list: () => Read<BridgeSessionsListData>;
  readonly subscribe: (notify: () => void) => () => void;
  /** The canonical bridge session behind an SDK alias or bridge id (`SdkSession.resolveAttachment`). */
  readonly attachment: (id: string) => Read<{ readonly sessionId: string }>;
  /** The exact attachment a reading scope names (`SdkSession.resolve`). */
  readonly session: (scope: HostSessionScope) => Read<{ readonly sessionId: string }>;
  /** The open-document row a sheet's Work key binds. */
  readonly document: (ref: DocumentRef) => Read<DocumentRow>;
}

const sessionCodec = Schema.Struct({ sessionId: Schema.String });
const documentRow = documentRefSchema.extend({
  address: addressSchema.nullable(),
  projectHome: z.string().nullable().optional(),
});
const rowCodec = Schema.declare((u): u is DocumentRow => documentRow.safeParse(u).success);
/** One selector's input and its fence: the selector with its exact arguments. */
const selector = (name: Exclude<keyof Inventory, "subscribe">, args: Schema.Json) => {
  const scope = canonicalJson([name, args]);
  return { input: { kind: "document", scope } satisfies RecordedInput, scope };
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
        document: (ref) =>
          bridge.list.pipe(
            Effect.mapError(
              (error) => new BridgeError(String(error), 503, { notDispatched: true }),
            ),
            Effect.flatMap((sessions) => {
              const open = sessions
                .find((session) => session.connected && session.sessionId === ref.session)
                ?.state?.openDocuments?.find((document) => document.openId === ref.openId);
              return open
                ? Effect.succeed({
                    session: ref.session,
                    openId: ref.openId,
                    address: (open.address as Address | null | undefined) ?? null,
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
  /** The live inventory, each answer or refusal kept as a taking of that selector. */
  static readonly capturing = (writer: RecordingWriter, observed?: TakingObserver) =>
    Layer.effect(
      HostSessionInventory,
      Effect.map(Effect.service(HostSessionInventory), (live) => {
        const keep = <A, I>(
          name: Exclude<keyof Inventory, "subscribe">,
          args: Schema.Json,
          codec: Schema.Codec<A, I>,
          read: Read<A>,
        ): Read<A> =>
          Effect.flatMap(Effect.context<RequestIdentity>(), (context) => {
            const { input, scope } = selector(name, args);
            return captureInput(
              writer,
              input,
              scope,
              codec,
              Effect.provide(read, context),
              observed,
              `inventory.${name}`,
            );
          });
        return {
          list: () => keep("list", null, bridgeSessionsListSchema, live.list()),
          subscribe: live.subscribe,
          attachment: (id) => keep("attachment", id, sessionCodec, live.attachment(id)),
          session: (scope) => keep("session", scope, sessionCodec, live.session(scope)),
          document: (ref) => keep("document", ref, rowCodec, live.document(ref)),
        } satisfies Inventory;
      }),
    );
  /** Recorded inventory only: a miss refuses, and no SDK or bridge is built or read. */
  static readonly recorded = (
    reader: RecordingReader,
    bindings: ReadonlyMap<string, string> = new Map(),
  ) => {
    const replay = <A, I>(
      name: Exclude<keyof Inventory, "subscribe">,
      args: Schema.Json,
      codec: Schema.Codec<A, I>,
    ) => {
      const { input, scope } = selector(name, args);
      return replayInput(reader, input, scope, codec, bindings.get(inputBindingKey(input, scope)));
    };
    return Layer.succeed(HostSessionInventory, {
      list: () => replay("list", null, bridgeSessionsListSchema),
      subscribe: () => () => {},
      attachment: (id) => replay("attachment", id, sessionCodec),
      session: (scope) => replay("session", scope, sessionCodec),
      document: (ref) => replay("document", ref, rowCodec),
    } satisfies Inventory);
  };
}
