import { once } from "node:events";
import { NodeSocket } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import {
  documentKeySchema,
  openFenceSchema,
  readingFrameSchema,
  readingKey,
  shellTransferSchema,
} from "@pe/agent-contracts";
import {
  BRIDGE_CONTRACT_VERSION,
  BRIDGE_PATH,
  HOST_CONTEXT_HEADER,
  HOST_CONTRACT_VERSION,
  bridgeFrameSchema,
  type BridgeStateSnapshot,
} from "@pe/host-contracts/contracts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { applyShellTransfer } from "@pe/runtime/resource-stream";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { RevitBridgeFixture } from "./bridge-layer.fixture.ts";
import { ownedSession } from "./callers.ts";
import { sessionView } from "./effect-test.ts";
import { bootHost } from "./real-server.ts";

vi.mock("../src/pe-revit-launch.ts", async (original) => ({
  ...(await original<typeof import("../src/pe-revit-launch.ts")>()),
  peRevitLauncher: () => {
    throw Error("The independent SDK census cannot supply this browser inventory");
  },
}));

const document = (name: string, openId: string, isActive: boolean) => ({
  key: fixtureDocumentKey(`C:/copies/${name}.rvt`),
  title: name,
  openId,
  fence: fixtureFence({ openId }),
  isActive,
});

const inventorySchema = z.object({
  documents: z.array(z.object({ key: documentKeySchema, fence: openFenceSchema })),
});
const shellRequest = { kind: "shell" } as const;

async function shellStream(host: { base: string; terminal: string }, signal: AbortSignal) {
  const url = new URL("/pe/resources", host.base);
  url.searchParams.set("connection", crypto.randomUUID());
  url.searchParams.set("keys", JSON.stringify([shellRequest]));
  const response = await fetch(url, { headers: { [HOST_CONTEXT_HEADER]: host.terminal }, signal });
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  if (!response.body) throw Error("Shell stream has no body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let current: ReturnType<typeof applyShellTransfer> = null;
  return async (expected: readonly string[]) => {
    while (true) {
      const end = buffer.indexOf("\n");
      if (end < 0) {
        const chunk = await reader.read();
        if (chunk.done) throw Error("Shell stream ended before providing inventory");
        buffer += chunk.value;
        continue;
      }
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.startsWith("data:")) continue;
      const frame = readingFrameSchema.parse(JSON.parse(line.slice(5)));
      if (frame.key !== readingKey(shellRequest) || frame.kind !== "snapshot") continue;
      const transfer = shellTransferSchema.parse(frame.value);
      if (!current) expect(transfer.kind).toBe("full");
      current = applyShellTransfer(current, transfer);
      if (!current) throw Error("The browser reducer rejected the shell transfer");
      const inventory = current.cut.Inventory.outcome;
      if (inventory.kind !== "success") continue;
      const { documents } = inventorySchema.parse(inventory.value);
      if (documents.map((row) => row.fence.openId).join(",") === expected.join(",")) {
        return documents;
      }
    }
  };
}

test("fenced connect, close, reopen and reconnect reach the normal shell SSE without SDK reads", async () => {
  const host = await bootHost({
    revitCompositionFactory: () => ({
      provider: RevitBridgeFixture,
      routes: HttpRouter.add("GET", BRIDGE_PATH, (request) =>
        Effect.flatMap(RevitBridge, (bridge) => bridge.handleConnection(request)),
      ),
    }),
  });
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]);
  const sockets: NodeSocket.NodeWS.WebSocket[] = [];
  const a = document("A", "first-A", false);
  const b = document("B", "active-B", true);
  const reopened = document("A", "second-A", false);
  const stateOf = (...openDocuments: (typeof a)[]) => {
    const { state } = sessionView({
      connected: true,
      state: { openDocuments, activeDocumentKey: b.key, activeDocumentTitle: b.title },
    });
    if (!state) throw Error("Missing fixture state");
    return state;
  };
  const connect = async (state: BridgeStateSnapshot) => {
    const socket = new NodeSocket.NodeWS.WebSocket(host.base.replace("http:", "ws:") + BRIDGE_PATH);
    sockets.push(socket);
    await once(socket, "open");
    const received = once(socket, "message");
    socket.send(
      JSON.stringify({
        kind: "Registration",
        registration: {
          ...ownedSession,
          processId: 42,
          processStartUtcUnixMs: 1000,
          sdkSessionId: "fixture",
          contractVersion: BRIDGE_CONTRACT_VERSION,
          hostContractVersion: HOST_CONTRACT_VERSION,
          state,
        },
      }),
    );
    const [ack] = await received;
    expect(Schema.decodeUnknownSync(bridgeFrameSchema)(JSON.parse(String(ack)))).toMatchObject({
      kind: "RegistrationAck",
      registrationAck: { accepted: true },
    });
    return socket;
  };
  try {
    const read = await shellStream(host, signal);
    await read([]);
    const socket = await connect(stateOf(a, b));
    expect(await read([a.openId, b.openId])).toEqual([
      { key: a.key, fence: a.fence },
      { key: b.key, fence: b.fence },
    ]);

    socket.send(JSON.stringify({ kind: "StateSync", stateSync: { state: stateOf(b) } }));
    expect(await read([b.openId])).toEqual([{ key: b.key, fence: b.fence }]);
    socket.send(JSON.stringify({ kind: "StateSync", stateSync: { state: stateOf(reopened, b) } }));
    expect(await read([reopened.openId, b.openId])).toEqual([
      { key: a.key, fence: reopened.fence },
      { key: b.key, fence: b.fence },
    ]);

    const lost = once(socket, "close");
    socket.terminate();
    await lost;
    await read([]);
    const recovered = await shellStream(host, signal);
    await recovered([]);
    await connect(stateOf(b));
    expect(await recovered([b.openId])).toEqual([{ key: b.key, fence: b.fence }]);
  } finally {
    abort.abort();
    for (const socket of sockets) socket.terminate();
    await host.close();
  }
}, 30_000);
