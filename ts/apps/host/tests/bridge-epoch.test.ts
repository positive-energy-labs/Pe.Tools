import { Effect, Exit, Fiber, Layer, Queue, Scope } from "effect";
import { expect } from "vite-plus/test";
import type { BridgeFrame } from "@pe/host-contracts/contracts";
import { RevitBridge, type HostBridgeEvent } from "@pe/host-internal/bridge";
import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { RevitProcessAlive } from "../src/bridge.ts";
import { RevitBridgeFixture as RevitBridgeLive } from "./bridge-layer.fixture.ts";
import { connectTestBridge } from "./bridge-fixture.ts";
import { captureLogs, effectTest } from "./effect-test.ts";

// D4 (KernelCustody EpochNoABA / EpochNeverDecreases): Register -> Replace -> Drop with a
// dispatched request holding the session -> Reconnect. The reconnected attachment must be
// issued a strictly newer epoch than every prior attachment of the same incarnation, never
// a reset derived from the connection the drop cleared to null.

const response = (requestId: string) =>
  JSON.stringify({
    kind: "Response",
    response: {
      resolvedDocumentKey: null,
      resolvedFence: null,
      requestId,
      ok: true,
      statusCode: 200,
      payloadJson: "{}",
      metrics: {
        requestBytes: 0,
        responseBytes: 0,
        revitExecutionMs: 0,
        roundTripMs: 0,
        serializationMs: 0,
      },
    },
  });

const turns = (n = 5) =>
  Effect.promise(async () => {
    for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
  });

effectTest("a reconnect after a drop never resets or reuses the bridge epoch", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const bridgeScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(bridgeScope, Exit.void));
    const context = yield* Layer.buildWithScope(RevitBridgeLive, bridgeScope).pipe(
      Effect.provideService(RevitProcessAlive, () => true),
    );
    const socket = () =>
      Effect.gen(function* () {
        const { bridge, incoming, outgoing, connection, target } = yield* connectTestBridge(
          42,
        ).pipe(Effect.provide(context));
        return {
          bridge,
          target,
          sent: Queue.take(outgoing).pipe(Effect.map((frame: BridgeFrame) => frame.request!)),
          answer: (requestId: string) => Queue.offer(incoming, response(requestId)),
          close: Fiber.interrupt(connection),
        };
      });
    const first = yield* socket();
    const call = (key: string) =>
      Effect.forkScoped(
        first.bridge.invoke(key, {}, null, first.target.session, { kind: "none" }, undefined),
      );

    const a = yield* call("test.a");
    const runningA = yield* first.sent;
    const b = yield* call("test.b");
    yield* turns();
    // Replace: same incarnation re-registers while the first socket is still current.
    const second = yield* socket();
    expect(second.target.session).toBe(first.target.session);
    yield* first.answer(runningA.requestId);
    expect(Exit.isSuccess(yield* Fiber.await(a))).toBe(true);
    const runningB = yield* second.sent; // B dispatched on the second attachment
    expect(runningB.operationKey).toBe("test.b");
    // Drop: the transport is lost while B is dispatched, so the session is retained with
    // a null connection; the next attachment must not derive its epoch from that null.
    yield* second.close;
    yield* turns();
    // Reconnect: same incarnation attaches again and answers B.
    const third = yield* socket();
    expect(third.target.session).toBe(first.target.session);
    yield* third.answer(runningB.requestId);
    expect(Exit.isSuccess(yield* Fiber.await(b))).toBe(true);

    const epochs = logs.lines.flatMap((line) => {
      const match = /epoch (\d+) replaces the previous connection/.exec(String(line.message));
      return match ? [Number(match[1])] : [];
    });
    // The first attachment is epoch 0; Replace issues 1 and the post-drop Reconnect must
    // issue 2 (strictly increasing, no ABA), not reset to 0.
    expect(epochs).toEqual([1, 2]);
  }).pipe(Effect.provide(logs.layer));
});

for (const changed of ["none", "documents", "active"] as const) {
  effectTest(
    changed === "documents"
      ? "a replacement registration publishes closed and opened document lifetimes"
      : changed === "active"
        ? "a replacement registration that switches the active document publishes the change"
        : "an unchanged replacement roster emits only connected and leaves Page admission alone",
    () =>
      Effect.gen(function* () {
        const bridge = yield* RevitBridge;
        const events: HostBridgeEvent[] = [];
        yield* Effect.acquireRelease(
          Effect.sync(() => bridge.subscribe((event) => events.push(event))),
          (release) => Effect.sync(release),
        );
        const first = yield* connectTestBridge(
          42,
          {},
          { activeDocumentKey: fixtureDocumentKey("C:/model.rvt") },
        );
        const [closed, kept] = first.openDocuments;
        const opened = { ...closed!, key: fixtureDocumentKey("new-opening") };
        const replacement = yield* connectTestBridge(
          42,
          {},
          {
            openDocuments: changed === "documents" ? [kept!, opened] : [kept!, closed!],
            // review-catalog-fast-9 #1: the same open documents, but Revit switched to the other one meanwhile.
            activeDocumentKey:
              changed === "active" ? kept!.key : fixtureDocumentKey("C:/model.rvt"),
          },
        );
        expect(replacement.target.session).toBe(first.target.session);
        yield* turns();
        expect(events.map(({ kind }) => kind)).toEqual(
          changed === "none"
            ? ["connected", "connected"]
            : ["connected", "connected", "state-sync"],
        );
        if (changed === "documents") {
          expect(events[2]).toMatchObject({
            sessionId: first.target.session,
            documents: [kept!.key, opened.key],
            closedDocuments: [closed!.key],
            openedDocuments: [opened.key],
          });
        }
        if (changed === "active")
          expect(events[2]).toMatchObject({
            sessionId: first.target.session,
            docChanged: true,
            closedDocuments: [],
          });
      }).pipe(
        Effect.provide(
          RevitBridgeLive.pipe(Layer.provide(Layer.succeed(RevitProcessAlive, () => true))),
        ),
      ),
  );
}
