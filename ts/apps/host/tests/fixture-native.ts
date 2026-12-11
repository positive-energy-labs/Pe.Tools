import { BridgeWireCodes } from "@pe/host-contracts/pe-revit-contract";
import { replay } from "./sdk-replay.ts";
import { findCredential } from "@pe/host-contracts/credential-read";
import { reveal } from "@pe/host-contracts/credential-read";
import { hostState } from "../src/host-ownership.ts";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { Context, Effect, Exit, Fiber, Layer, Queue, Scope } from "effect";
import type { BridgeStateSnapshot } from "@pe/host-contracts/contracts";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import type { HostOpResponse } from "@pe/host-contracts/operation-types";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { linkedCatalog } from "@pe/mcps/product-catalog";
import { createFixtureHost } from "../../../packages/host-contracts/src/fixture-host.ts";
import { BridgeError, RevitBridge } from "@pe/host-internal/bridge";
import { TestSdkBridge, TestSdkBridgeLive, type TestSdkSessionHandle } from "./sdk-test-bridge.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { recordBridgeWireReply } from "./bridge-wire-fixture.ts";
import { settle, callRouteOver } from "./effect-test.ts";
import type { makeCallRoute } from "../src/call-route.ts";
import { gatewayNativeLeaves } from "../src/gateway-actions.ts";
import { HomeFiles } from "@pe/host-internal/home-files";
import { HostDocumentMarks } from "../src/document-marks.ts";
import { PictureCaptureStore } from "../src/captures-route.ts";
import { SdkDriver } from "../src/sdk-session.ts";
import { serveRoutes } from "./real-server.ts";
import { fakeT3RunSource } from "./t3-run-source.ts";
import { mintContext as registeredMintContext, retireContext } from "../src/control.ts";
const mintContext = (...args: Parameters<typeof registeredMintContext>) =>
  reveal(registeredMintContext(...args));
import { HOST_CONTEXT_HEADER, HOST_ENGINE_CALL_HEADER } from "@pe/host-contracts/contracts";
import type { Caller, ReceiptStamp, Touched } from "@pe/host-contracts/agent";
import { sdkSessions } from "./native-receipt-fixture.ts";
import { installFakeSdkCli, type FakeSdkCliHandler } from "./sdk-cli-fixture.ts";
import { join } from "node:path";
import { nativeRecordings } from "./native-recordings.ts";
import { peApiErrorsLayer } from "../src/pe-routes.ts";

const fetchRecorded = globalThis.fetch;

/** Socket adaptation only: all native replies and checks belong to the one fixture transport. */
export async function fixtureNative(
  location: string | { path: string; stamp: ReceiptStamp },
  ...recordings: string[]
) {
  const directory = typeof location === "string" ? location : location.path;
  const stamp = typeof location === "string" ? null : location.stamp;
  let selected = nativeRecordings(...recordings);
  let trackedRegionIds: readonly string[] | undefined;
  let roomsUnreadable: string | undefined;
  let roomsPlans: readonly string[] | undefined;
  let linkCapacityRefusal: string | undefined;
  let catalogReply: object | undefined;
  let replacementEvidence: HostOpResponse<"takeoffs.record-replacements"> = {
    regions: null,
    registry: null,
  };
  const actionLeaves = (action: string) => {
    if (action.startsWith("native:")) {
      const key = action.slice("native:".length);
      const op = hostOpCatalog.find((op) => op.key === key);
      // A direct public native door is its generated leaf; a semantic action uses its real uses.
      return op && !op.internal ? [key] : undefined;
    }
    const declaration = linkedCatalog().entries.get(`command:${action}`);
    if (declaration)
      return declaration.uses.map((use) => (typeof use === "string" ? use : use.key));
    // A public native operation admitted as an action uses its own generated declaration.
    return hostOpCatalog.some((op) => op.key === action && !op.internal)
      ? gatewayNativeLeaves(action)
      : undefined;
  };
  const makeTransport = () =>
    createFixtureHost(hostOpCatalog, selected.responses, {
      sources: selected.sources,
      actionLeaves,
    });
  let transport = makeTransport();
  const scope = Scope.makeUnsafe();
  const context = await settle(
    Layer.buildWithScope(
      TestSdkBridgeLive.pipe(
        Layer.provideMerge(ActionJournalService.live(stamp, stateFixture(directory))),
      ),
      scope,
    ),
  );
  const actualBridge = Context.get(context, RevitBridge);
  const bridgeControl = Context.get(context, TestSdkBridge);
  let nextInventory: (() => Promise<void>) | undefined;
  const bridge = {
    ...actualBridge,
    list: Effect.suspend(() => {
      const pause = nextInventory;
      nextInventory = undefined;
      return pause
        ? Effect.promise(pause).pipe(Effect.andThen(actualBridge.list))
        : actualBridge.list;
    }),
  };
  const journal = Context.get(context, ActionJournalService);
  let beforeReply: (key: string) => Promise<void> = async () => {};
  let emitDocumentChange: (() => Promise<void>) | undefined;
  let loseReply: string | undefined;
  let refuseDeliveredReply: string | undefined;
  let lostReply:
    | {
        requestId: string;
        operation: string;
        resolved: {
          key: import("@pe/host-contracts/agent").DocumentKey;
          fence: import("@pe/host-contracts/agent").OpenFence;
        } | null;
        value: unknown;
        touched?: Touched;
      }
    | undefined;
  const touched = new Map<string, Touched>();
  const recoveryReplies = new Map<string, NonNullable<typeof lostReply>>();
  let opResultReads = 0;
  const calls: { key: string; input: unknown; action: string | null | undefined }[] = [];
  const tokens = new Map<string, string>();
  const handlers: Promise<{ close(): Promise<void> }>[] = [];
  const cleanups: (() => void)[] = [];
  return {
    bridge,
    journal,
    calls,
    reportLinkCapacityRefusal(reason: string) {
      linkCapacityRefusal = reason;
    },
    reportTrackedRooms(ids: readonly string[]) {
      trackedRegionIds = ids;
    },
    reportRoomsUnreadable(reason: string) {
      roomsUnreadable = reason;
    },
    reportRoomsPlans(ids: readonly string[]) {
      roomsPlans = ids;
    },
    reportTakeoffReplacements(evidence: HostOpResponse<"takeoffs.record-replacements">) {
      replacementEvidence = evidence;
    },
    /** SDK `op result` reads, the only native evidence recovery asks for. */
    get opResultReads() {
      return opResultReads;
    },
    // Controlled scenario evidence, separate from the unchanged pre-touched recordings.
    // Never infer a clean outcome from the operation catalog or the retained payload's status.
    reportTouched(operation: string, value: Touched) {
      touched.set(operation, value);
    },
    onRequest(listener: (key: string) => Promise<void>) {
      beforeReply = listener;
    },
    loseNextReply(operation: string) {
      loseReply = operation;
    },
    refuseNextDeliveredReply(operation: string) {
      refuseDeliveredReply = operation;
    },
    makeLostReplyRecoverable() {
      if (!lostReply) throw Error("No lost recording reply");
      recoveryReplies.set(lostReply.requestId, lostReply);
    },
    async deliverLostReply(socket: Pick<TestSdkSessionHandle, "complete">) {
      if (!lostReply) throw Error("No lost recording reply");
      const reply = lostReply;
      lostReply = undefined;
      if (reply.touched)
        await recordBridgeWireReply(reply.requestId, reply.operation, {
          result: reply.value,
          touched: reply.touched,
        });
      await settle(
        socket.complete(reply.requestId, {
          kind: "ok",
          value: reply.value,
          ranOn: reply.resolved,
        }),
      );
    },
    changeAfterPreparation(actionId: string, milliseconds: number) {
      let injected = false;
      // Observe a real durable preparation; inject only an incoming bridge event and inventory delay.
      const stop = journal.subscribe({ kinds: ["action"] }, (receipt) => {
        if (receipt.body.kind !== "action") return;
        const row = receipt.body.value;
        if (row.id !== actionId || row.prepared.state !== "ready" || injected) return;
        injected = true;
        nextInventory = async () => {
          await new Promise((resolve) => setTimeout(resolve, milliseconds));
        };
        if (!emitDocumentChange) throw Error("No connected recording transport");
        void emitDocumentChange();
      });
      return { injected: () => injected, stop };
    },
    get transport() {
      return transport;
    },
    select(...names: string[]) {
      const next = nativeRecordings(...names);
      selected = {
        responses: { ...selected.responses, ...next.responses },
        sources: { ...selected.sources, ...next.sources },
      };
      transport = makeTransport();
    },
    actions(
      deps: Parameters<typeof makeCallRoute>[1] & { sdk?: FakeSdkCliHandler } = {},
      captures?: Parameters<typeof makeCallRoute>[0],
      composition: Parameters<typeof makeCallRoute>[2] = {},
      routes: Layer.Layer<never, any, any> = Layer.empty,
      admittedCaller?: Caller,
    ) {
      const { sdk: customSdk, ...callDeps } = deps;
      const readSdk: FakeSdkCliHandler = customSdk ?? sdkSessions;
      const sdkHandler = async (args: readonly string[]) => {
        if (args[0] === "op" && args[1] === "result") opResultReads++;
        const reply =
          args[0] === "op" && args[1] === "result" ? recoveryReplies.get(args[2]!) : undefined;
        if (!reply) return readSdk(args);
        const step = (await journal.list())
          .flatMap((row) => row.steps)
          .find((step) => step.id === reply.requestId);
        if (!step?.process) throw Error("No admitted native process for recovery");
        // The retained DTO stays unchanged. Explicit scenario evidence supplies the current
        // OpReceiptResponse frame; production decoders and exact receipt matching still decide.
        const envelope = JSON.parse(replay("op-result"));
        envelope.result.requestId = reply.requestId;
        Object.assign(envelope.result.receipt, {
          requestId: reply.requestId,
          key: reply.operation,
          pid: step.process.pid,
          processStartUtc: step.process.processStartUtc,
        });
        envelope.result.response = { payload: reply.value, touched: reply.touched };
        return JSON.stringify(envelope);
      };
      const fakeCliReady = installFakeSdkCli(sdkHandler).then((release) => {
        cleanups.push(release);
        return release;
      });
      const t3 = fakeT3RunSource();
      const web = fakeCliReady.then(() =>
        serveRoutes(
          Layer.mergeAll(routes, callRouteOver(journal, captures, callDeps, composition)).pipe(
            Layer.provide(peApiErrorsLayer),
            Layer.provide(
              Layer.mergeAll(HomeFiles.layer(hostState().home), HostDocumentMarks.layer),
            ),
            Layer.provideMerge(
              PictureCaptureStore.layer(stateFixture(join(directory, "pictures"))),
            ),
          ),
          bridge,
          Layer.succeed(SdkDriver, (args) =>
            Effect.promise(async () => {
              const out = await sdkHandler(args);
              return typeof out === "string" ? out : out.stdout;
            }),
          ),
          admittedCaller,
          t3.resolve,
        ),
      );
      handlers.push(web);
      const request = async (req: Request, caller: Caller = { kind: "human", via: "local" }) => {
        const server = await web;
        const headers = new Headers(req.headers);
        const identity = JSON.stringify(caller);
        if (caller.kind !== "anonymous") {
          if (caller.kind === "pea") {
            let auth = tokens.get(identity);
            if (!auth) {
              const ancestors =
                caller.root &&
                (!caller.run ||
                  caller.root.thread !== caller.run.thread ||
                  caller.root.turn !== caller.run.turn)
                  ? [caller.root]
                  : [];
              auth = t3.bearerHeaders({
                thread: caller.thread,
                turn: caller.run?.turn ?? null,
                ancestors,
              }).authorization;
              tokens.set(identity, auth);
            }
            headers.set("authorization", auth);
            if (caller.run?.engineCallId)
              headers.set(HOST_ENGINE_CALL_HEADER, caller.run.engineCallId);
          } else {
            if (caller.kind !== "human" && caller.kind !== "external-mcp")
              throw Error(`Fixture needs a real browser identity for ${caller.kind}`);
            if (!tokens.has(identity))
              tokens.set(
                identity,
                mintContext(caller.kind === "human" ? { ...caller, via: "cli" } : caller),
              );
            headers.set(HOST_CONTEXT_HEADER, tokens.get(identity)!);
          }
        }
        const url = new URL(req.url);
        return fetchRecorded(
          new Request(server.base + url.pathname + url.search, {
            method: req.method,
            headers,
            signal: req.signal,
            ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: await req.text() }),
          }),
        );
      };
      return Object.assign(
        (body: unknown, caller?: Caller) =>
          request(
            new Request("http://host/actions", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
            caller,
          ),
        { request },
      );
    },
    replyToCatalog(value: object) {
      catalogReply = value;
    },
    async connect(state: Partial<BridgeStateSnapshot> = {}, pid = 42) {
      const socket = await settle(bridgeControl.attach({ processId: pid, state }));
      emitDocumentChange = () =>
        settle(
          socket.emit({
            sessionId: socket.sessionId,
            kind: "event",
            eventName: "document-changed",
            changedDocuments: [socket.target.key],
          }),
        );
      await settle(
        Effect.forkIn(
          Effect.gen(function* () {
            while (true) {
              const req = yield* Queue.take(socket.outgoing);
              const input: unknown = req.body ?? {};
              const takeoffReplacementRead = req.key === "takeoffs.record-replacements";
              const modeledRoster =
                req.key === "rooms.roster" &&
                (trackedRegionIds !== undefined || roomsPlans !== undefined);
              if (!takeoffReplacementRead && !modeledRoster)
                calls.push({ key: req.key, input, action: req.via });
              yield* Effect.promise(() => beforeReply(req.key));
              try {
                // Effect-owned preparation reads can lack the ALS-derived command on the request.
                // Use the real journal admission; refuse ambiguous concurrent command ownership.
                const active = req.via
                  ? []
                  : (yield* Effect.promise(() => journal.list())).filter(
                      (row) => row.state === "running",
                    );
                const owners = [
                  ...new Set(
                    active
                      .map((row) => row.key)
                      .filter((key) => !modeledRoster || actionLeaves(key)?.includes(req.key)),
                  ),
                ];
                if (owners.length > 1)
                  throw Error("Fixture cannot attribute this native read to one admitted action");
                const action = req.via ?? owners[0] ?? `native:${req.key}`;
                // This read models fixture state rather than a replay of a native mutation.
                const linkCapacity = req.key === "takeoffs.rhvac-links.preflight";
                if (linkCapacity) {
                  transport.admit(action, req.key, input);
                  if (linkCapacityRefusal) throw Error(linkCapacityRefusal);
                }
                const value =
                  req.key === "host.ops.catalog" && catalogReply
                    ? catalogReply
                    : takeoffReplacementRead
                      ? nativeResponseSchema("takeoffs.record-replacements").parse(
                          replacementEvidence,
                        )
                      : modeledRoster
                        ? (transport.admit(action, req.key, input),
                          nativeResponseSchema("rooms.roster").parse({
                            levels: [
                              {
                                name: "Fixture level",
                                elevation: 0,
                                views: (roomsPlans ?? []).map((uniqueId) => ({
                                  uniqueId,
                                  name: uniqueId,
                                  type: "FloorPlan",
                                })),
                              },
                            ],
                            regions: [],
                            unreadable: roomsUnreadable
                              ? [{ parameter: "_PE_RoomsRegions", reason: roomsUnreadable }]
                              : [],
                            trackedRegionIds: roomsUnreadable ? null : trackedRegionIds,
                          }))
                        : linkCapacity
                          ? { writes: [] }
                          : transport.reply(action, req.key, input);
                if (loseReply === req.key || refuseDeliveredReply === req.key) {
                  // Drop a validated recorded answer only after production persisted delivery evidence.
                  yield* Effect.promise(async () => {
                    const limit = Date.now() + 2_000;
                    while (
                      !(await journal.list()).some((row) =>
                        row.steps.some((step) => step.id === req.requestId && step.dispatchedAt),
                      )
                    ) {
                      if (Date.now() > limit)
                        throw Error("Delivery was not durably recorded before transport loss");
                      await new Promise<void>((resolve) => setImmediate(resolve));
                    }
                  });
                  if (refuseDeliveredReply === req.key) {
                    refuseDeliveredReply = undefined;
                    const opTouched = touched.get(req.key);
                    yield* Effect.promise(() =>
                      recordBridgeWireReply(req.requestId, req.key, {
                        verdict: "refused",
                        ...(opTouched
                          ? { touched: opTouched }
                          : { code: BridgeWireCodes.QueueDisposed }),
                      }),
                    );
                    yield* socket.complete(req.requestId, {
                      kind: "failed",
                      error: new BridgeError("Injected late transport refusal", 409, {
                        ...(opTouched
                          ? { dispatched: true as const }
                          : { nativeOutcome: BridgeWireCodes.QueueDisposed }),
                      }),
                    });
                    continue;
                  }
                  loseReply = undefined;
                  lostReply = {
                    requestId: req.requestId,
                    operation: req.key,
                    resolved: req.target,
                    value,
                    touched: touched.get(req.key),
                  };
                  yield* socket.end;
                  continue;
                }
                const opTouched = touched.get(req.key);
                yield* Effect.promise(() =>
                  recordBridgeWireReply(req.requestId, req.key, {
                    result: value,
                    ...(opTouched ? { touched: opTouched } : {}),
                  }),
                );
                yield* socket.complete(req.requestId, {
                  kind: "ok",
                  value,
                  ranOn: req.target,
                });
              } catch (error) {
                yield* socket.complete(req.requestId, {
                  kind: "failed",
                  error: new BridgeError(String(error), 409, { dispatched: true }),
                });
              }
            }
          }),
          scope,
        ),
      );
      return socket;
    },
    close: async () => {
      // A corrupt journal can reject startup; still retire contexts and close the owning scope.
      const stopped = await Promise.allSettled(handlers.map(async (web) => (await web).close()));
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
      for (const header of tokens.values()) {
        const token = findCredential(header);
        if (token) retireContext(token);
      }
      await settle(Scope.close(scope, Exit.void));
      const failed = stopped.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    },
  };
}
