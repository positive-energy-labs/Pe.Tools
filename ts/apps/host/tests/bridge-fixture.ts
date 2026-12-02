import { HOST_CONTRACT_VERSION } from "@pe/host-contracts/contracts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { ownedSession } from "./callers.ts";
import { Effect, Queue } from "effect";
import { type HttpServerRequest } from "effect/http";
import {
  BRIDGE_CONTRACT_VERSION,
  type BridgeFrame,
  type BridgeRequest,
  type BridgeStateSnapshot,
} from "@pe/host-contracts/contracts";
import { RevitBridge } from "@pe/host-internal/bridge";
export function resolvedFixtureDocument(
  rows: BridgeStateSnapshot["openDocuments"],
  request: BridgeRequest,
) {
  const row = rows.find(({ key }) => key === request.targetDocumentKey);
  return { resolvedDocumentKey: row?.key ?? null, resolvedFence: row?.fence ?? null };
}
/** The selected fixture open's exact act: a write on it names this key and fence. */
export const selectedAct = {
  key: fixtureDocumentKey("C:/model.rvt"),
  fence: fixtureFence({ openId: "selected-open" }),
};
export const registerTestBridge = (
  processId = 42,
  ownership: Record<string, unknown> = {},
  state: Partial<BridgeStateSnapshot> = {},
) =>
  Effect.gen(function* () {
    const bridge = yield* RevitBridge;
    // A string is one frame; an array is one socket batch, decoded frame by frame in one pull.
    const incoming = yield* Queue.make<string | readonly string[]>();
    const outgoing = yield* Queue.make<BridgeFrame>();
    // This substitutes only the socket. Registration, JSON frame decoding, response mailbox,
    // invokeSession, BridgeError and operation-owner classification are production code.
    const req = {
      upgrade: Effect.succeed({
        writer: Effect.succeed({
          write: (raw: string) => Queue.offer(outgoing, JSON.parse(raw)).pipe(Effect.asVoid),
        }),
        reader: Effect.succeed({
          pull: Queue.take(incoming).pipe(
            Effect.map((raw) => (typeof raw === "string" ? [raw] : raw)),
          ),
        }),
      }),
    } as unknown as HttpServerRequest.HttpServerRequest;
    const connection = yield* Effect.forkScoped(bridge.handleConnection(req));
    const openDocuments = (
      state.openDocuments ?? [
        {
          openId: "selected-open",
          key: fixtureDocumentKey("C:/model.rvt"),
          fence: fixtureFence({ openId: "selected-open" }),
          title: "Selected",
          address: "C:/model.rvt",
          isActive: false,
          isFamilyDocument: false,
          projectHome: null,
        },
        {
          openId: "other-open",
          key: fixtureDocumentKey("C:/other.rvt"),
          fence: fixtureFence({ openId: "other-open" }),
          title: "Active",
          address: "C:/other.rvt",
          isActive: true,
          isFamilyDocument: false,
          projectHome: null,
        },
      ]
    ).map((document) => ({
      key: fixtureDocumentKey(document.address ?? document.title),
      fence: fixtureFence(document),
      ...document,
    }));

    yield* Queue.offer(
      incoming,
      JSON.stringify({
        kind: "Registration",
        registration: {
          processId,
          processStartUtcUnixMs: 1000,
          sdkSessionId: "4242",
          contractVersion: BRIDGE_CONTRACT_VERSION,
          hostContractVersion: HOST_CONTRACT_VERSION,
          ...ownedSession,
          ...ownership,
          state: {
            activeDocumentIsFamilyDocument: false,
            activeDocumentIsModelInCloud: false,
            activeDocumentIsWorkshared: false,
            activeDocumentObservedAtUnixMs: 1,
            hasActiveDocument: true,
            activeDocumentPath: "C:/model.rvt",
            revitVersion: "test",
            runtimeAssemblies: [],
            runtimeFramework: "test",
            ...state,
            openDocuments,
          },
        },
      }),
    );
    return { bridge, incoming, outgoing, connection, openDocuments };
  });

export const connectTestBridge = (...args: Parameters<typeof registerTestBridge>) =>
  Effect.gen(function* () {
    const registration = yield* registerTestBridge(...args);
    const ack = yield* Queue.take(registration.outgoing);
    // The selected fixture document: its session, and the exact act (key and fence) on it.
    const target = { session: ack.registrationAck!.sessionId!, ...selectedAct };
    return { ...registration, target, ack };
  });
