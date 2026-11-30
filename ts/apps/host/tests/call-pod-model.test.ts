import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Fiber, Layer, Queue } from "effect";
import { HttpRouter } from "effect/http";
import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import { expect, test, vi } from "vite-plus/test";
import {
  callRouteOver,
  detachedBridge,
  effectTest,
  journalAt,
  sessionView,
  testHostInputs,
} from "./effect-test.ts";
import { pea } from "./callers.ts";
import { sdkSessions } from "./native-receipt-fixture.ts";
import { nativeReadRoot } from "../src/native-read-root.ts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { SdkDriver } from "../src/sdk-session.ts";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { hostOwnership } from "../src/host-ownership.ts";
import { admittedRequestIdentity, RequestIdentity } from "@pe/host-internal/request-identity";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { connectTestBridge, selectedAct } from "./bridge-fixture.ts";
import { RevitBridgeLive } from "../src/bridge.ts";
import { NativeReadRecorder } from "@pe/host-internal/dispatch";
import { writeAct } from "../src/read-fences.ts";

const manifest = {
  id: "tour",
  for: { title: "Chadds", probes: [{ elementId: 42, uniqueId: "chadds-42" }] },
};
const sourceBundle = {
  files: [
    { path: "pod.json", bytesBase64: Buffer.from(JSON.stringify(manifest)).toString("base64") },
  ],
};

test.each(["bundle", "source-path", "unscoped"] as const)(
  "C3: Pea /call refuses a wrong-model or unresolved Pod through %s",
  async (door) => {
    await withCall(async (send, calls, root) => {
      if (door === "source-path") {
        const home = join(root, "home");
        vi.stubEnv("PE_TOOLS_PRODUCT_HOME", home);
        await mkdir(join(home, "Pods", "Tour", "src"), { recursive: true });
        await writeFile(join(home, "pe-home.json"), '{"tier":"user"}');
        await writeFile(join(home, "Pods", "Tour", "pod.json"), JSON.stringify(manifest));
        await writeFile(join(home, "Pods", "Tour", "src", "Run.cs"), "class Run {}");
      }
      const response = await send(
        {
          sourcePath: "src/Run.cs",
          workspaceKey: "Tour",
          // A Pod run is a read at /call only when it says so: native takes the declared mode otherwise.
          permissionMode: "ReadOnly",
          ...(door === "source-path" ? {} : { sourceBundle }),
        },
        door !== "unscoped",
      );
      expect(response.status, await response.clone().text()).toBe(409);
      if (door === "unscoped") {
        // Before gatewayTarget can resolve the active document, /call requires an exact read target.
        expect(await response.json()).toMatchObject({
          message:
            "Submit the original exact admission to /actions; raw mutation dispatch is retired",
          notDispatched: true,
        });
        expect(calls).toEqual([]);
        return;
      }
      expect(await response.json()).toMatchObject({
        kind: "InvalidRequest",
        message: "this Pod is for Chadds; the bound document is Other",
      });
      expect(calls).toEqual(["revit.detail.elements"]);
    });
  },
);

test.each([{ input: [] }, { input: { sourceBundle: { files: "invalid" } } }])(
  "/call refuses malformed script input with typed 400: $input",
  async ({ input }) => {
    await withCall(async (send, calls) => {
      const response = await send(input);
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await response.json()).toMatchObject({ kind: "InvalidRequest" });
      expect(calls).toEqual([]);
    });
  },
);

test("/call refuses case-twin native keys before read admission or bridge dispatch", async () => {
  await withCall(async (send, calls) => {
    const response = await send({
      scriptContent: "Result(1);",
      permissionMode: "ReadOnly",
      PermissionMode: "NoTransaction",
    });
    expect(response.status, await response.clone().text()).toBe(400);
    expect(await response.json()).toMatchObject({
      kind: "InvalidRequest",
      message: expect.stringContaining("must NOT have additional properties"),
    });
    expect(calls).toEqual([]);
  });
});

test("/call cannot record the requested open when the script reply omits it", async () => {
  await withCall(async (send) => {
    const response = await send({ scriptContent: "Result(1);", permissionMode: "ReadOnly" });
    expect(response.status).toBe(200);
    const target = {
      kind: "document" as const,
      key: podModel,
      fence: fixtureFence({ openId: "open-a" }),
    };
    expect(() => writeAct(pea(), target, false)).toThrow("Read this document before writing it");
  });
});

effectTest("dispatcher records only the open confirmed by the script reply", () =>
  Effect.gen(function* () {
    const { bridge, incoming, outgoing, target } = yield* connectTestBridge();
    const recorded = vi.fn();
    for (const confirmed of [false, true]) {
      const running = yield* Effect.forkScoped(
        bridge
          .invoke(
            "scripting.execute",
            { scriptContent: "Result(1);", permissionMode: "ReadOnly" },
            selectedAct,
            target.session,
            { kind: "key", key: target.key },
            undefined,
          )
          .pipe(Effect.provideService(NativeReadRecorder, recorded)),
      );
      const { request } = yield* Queue.take(outgoing);
      expect(request?.targetDocumentKey).toBe(target.key);
      yield* Queue.offer(
        incoming,
        JSON.stringify({
          kind: "Response",
          response: {
            requestId: request?.requestId,
            ok: true,
            statusCode: 200,
            payloadJson: '{"status":"Succeeded"}',
            metrics: {
              requestBytes: 0,
              responseBytes: 0,
              revitExecutionMs: 0,
              roundTripMs: 0,
              serializationMs: 0,
            },
            resolvedDocumentKey: confirmed ? target.key : null,
            resolvedFence: confirmed ? target.fence : null,
          },
        }),
      );
      const answer = yield* Fiber.join(running);
      expect(answer.target.ranOn).toEqual(confirmed ? selectedAct : null);
      expect(recorded).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    }
    expect(recorded).toHaveBeenCalledWith(selectedAct);
  }).pipe(Effect.provide(RevitBridgeLive)),
);

const podModel = fixtureDocumentKey("pod-model");
async function withCall(
  run: (
    send: (input: unknown, scoped?: boolean | HostSessionScope) => Promise<Response>,
    calls: string[],
    root: string,
  ) => Promise<void>,
  duplicate = false,
) {
  const root = await mkdtemp(join(tmpdir(), "pe-call-pod-"));
  const journal = journalAt(join(root, "journal.jsonl"), Date.now);
  const calls: string[] = [];
  const session = sessionView({
    ...hostOwnership,
    connected: true,
    sessionId: "bridge-a",
    processId: 42,
    processStartUtcUnixMs: 1000,
    state: { openDocuments: [{ openId: "open-a", key: podModel, isActive: true }] },
  });
  const bridge = detachedBridge({
    list: Effect.succeed(
      duplicate ? [session, { ...session, sessionId: "bridge-b", processId: 43 }] : [session],
    ),
    snapshot: () => Effect.succeed(session),
    invoke: (key) =>
      Effect.sync(() => {
        calls.push(key);
        return {
          value:
            key === "revit.detail.elements"
              ? { documentTitle: "Other", entries: [] }
              : { status: "Succeeded" },
          target: { session: "bridge-a", document: null, documentKey: null },
        };
      }),
  });
  const web = HttpRouter.toWebHandler(
    callRouteOver(journal, undefined, { sdk: sdkSessions }, { captureHostOp: () => {} }).pipe(
      Layer.provide(testHostInputs),
      HttpRouter.provideRequest(Layer.succeed(RevitBridge, bridge)),
      nativeReadRoot(Layer.succeed(SdkDriver, (args) => Effect.promise(() => sdkSessions(args)))),
      HttpRouter.provideRequest(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
      Layer.provideMerge(Layer.succeed(RevitBridge, bridge)),
    ),
    { disableLogger: true },
  );
  const send = (input: unknown, scoped: boolean | HostSessionScope = true) =>
    web.handler(
      new Request("http://host/call", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "scripting.execute", request: input }),
      }),
      Context.make(
        RequestIdentity,
        admittedRequestIdentity(
          pea(),
          typeof scoped === "object"
            ? scoped
            : scoped
              ? { bridgeSessionId: "bridge-a", documentKey: podModel }
              : {},
        ),
      ),
    );
  try {
    await run(send, calls, root);
  } finally {
    await web.dispose();
    await journal.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

test("/call requires a session for a duplicate key and never redirects a missing named attachment", async () => {
  await withCall(async (send, calls) => {
    const input = { scriptContent: "Result(1);", permissionMode: "ReadOnly" };
    const target = { documentKey: podModel };
    const ambiguous = await send(input, target);
    expect(ambiguous.status).toBe(409);
    expect(await ambiguous.json()).toMatchObject({ message: "ambiguous" });
    const closed = await send(input, { ...target, bridgeSessionId: "closed" });
    expect(closed.status).toBe(409);
    expect(await closed.json()).toMatchObject({ message: "document-closed" });
    expect(calls).toEqual([]);
    const named = await send(input, { ...target, bridgeSessionId: "bridge-a" });
    expect(named.status, await named.clone().text()).toBe(200);
    expect(calls).toEqual(["scripting.execute"]);
  }, true);
});
