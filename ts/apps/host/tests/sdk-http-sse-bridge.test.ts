import { createServer, type ServerResponse } from "node:http";
import { writeFile } from "node:fs/promises";
import { storedAction } from "./storage.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import { NodeServices } from "@effect/platform-node";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { documentActTargetSchema } from "@pe/host-contracts/agent";
import { RevitBridge } from "@pe/host-internal/bridge";
import { command } from "@pe/host-internal/command-executor";
import { computeBridgeSessionId } from "@pe/host-contracts/contracts";
import { BridgeWireCodes, sessionListArgv } from "@pe/host-contracts/pe-revit-contract";
import { catalogCommandContext } from "@pe/host-internal/catalog-command-context";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { readBridge, RevitBridgeLive } from "../src/bridge.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { discoverSdkBridge, SdkBridgeDiscovery } from "../src/sdk-bridge-discovery.ts";
import { SdkDriver } from "../src/sdk-session.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { readNativeReceipt } from "../src/native-receipts.ts";
import { settle } from "./effect-test.ts";
import { sdkEnvelope } from "./native-receipt-fixture.ts";
import { withFakeSdkCli } from "./sdk-cli-fixture.ts";

const caller = { kind: "human", via: "local" } as const;
const token = "sdk-test-session-token";
const nativeProcess = {
  pid: process.pid,
  processStartUtc: "1970-01-01T00:00:01.0000000Z",
  executable: "Revit.exe",
};
const endpointIdentity = {
  pid: nativeProcess.pid,
  processStartUtc: nativeProcess.processStartUtc,
  revitVersion: 2026,
  instanceId: "first",
};
const touched = { kind: "none" };
const observation = { documentKey: "project:old", revision: 2 };
const wrote = { kind: "wrote", transactions: ["Apply"], added: 0, modified: 1, deleted: 0 };

function snapshot(incarnationId: string, seq: number, title: string, withHistory: boolean) {
  const openId = `${incarnationId}-open`;
  const key = `project:${title}`;
  const fence = { incarnationId, openId, keyEpoch: 0 };
  return {
    incarnationId,
    seq,
    documents: [
      {
        openId,
        key,
        fence,
        title,
        path: null,
        window: "windowed",
        isActive: true,
        isFamily: false,
        persistence: "unsaved",
        changeRevision: 7,
        stamp: { saves: 0, isModified: true },
      },
    ],
    lineage: withHistory
      ? [
          {
            lineageId: "saved",
            seq: 1,
            incarnationId,
            kind: "save-as",
            fromKey: "project:prior",
            toKey: key,
            fromFence: null,
            toFence: fence,
          },
        ]
      : [],
    modal: withHistory ? { title: "Save", class: "dialog", handle: null } : null,
  };
}

function sendSnapshot(response: ServerResponse, frame: ReturnType<typeof snapshot>) {
  response.write(
    `: keepalive\n\nid: ${frame.incarnationId}:${frame.seq}\nevent: snapshot\ndata: ${JSON.stringify(frame)}\n\n`,
  );
}

test("SDK HTTP receipts, cancellation, lost replies, and SSE incarnation reset", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-sdk-http-sse-"));
  const scope = Scope.makeUnsafe();
  const originalPost = Promise.withResolvers<string>();
  const runningPost = Promise.withResolvers<string>();
  const abandonedPost = Promise.withResolvers<string>();
  const allowLate = Promise.withResolvers<void>();
  const secondStream = Promise.withResolvers<string>();
  const streamClosed = Promise.withResolvers<void>();
  const requests: string[] = [];
  const posts: string[] = [];
  const attempts = new Map<string, Record<string, unknown>>();
  const opening = snapshot("first", 8, "old", true).documents[0]!;
  const target = documentActTargetSchema.parse({ key: opening.key, fence: opening.fence });
  let firstStream: ServerResponse | undefined;
  let executions = 0;
  let persistedBeforePost: unknown;
  const server = createServer((request, response) => {
    const handle = async () => {
      expect(request.headers["x-pe-revit-token"]).toBe(token);
      const path = request.url!;
      requests.push(`${request.method} ${path}`);
      if (path.startsWith("/events")) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        if (!firstStream) {
          firstStream = response;
          sendSnapshot(response, snapshot("first", 8, "old", true));
        } else {
          response.on("close", streamClosed.resolve);
          sendSnapshot(response, snapshot("second", 0, "new", false));
          secondStream.resolve(path);
        }
        return;
      }
      const send = (frame: unknown) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(frame));
      };
      if (path === "/status")
        return send({
          ...endpointIdentity,
          ok: true,
          sessionId: "sdk-wire-test",
          executionOwners: [
            {
              assembly: "Pe.App",
              payload: hostOwnership.lane === "dev" ? "checkout" : "installed",
              sourceRoot: hostOwnership.sourceRoot,
              installedRoot: hostOwnership.installedRoot,
            },
          ],
        });
      if (path === "/op/run") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const {
          requestId,
          key,
          body,
          target: sentTarget,
        } = z
          .object({
            requestId: z.uuid(),
            key: z.string(),
            body: z.object({ mode: z.string().optional() }),
            target: documentActTargetSchema.optional(),
          })
          .parse(JSON.parse(Buffer.concat(chunks).toString()));
        if (key === "project.home.get") {
          return send({
            requestId,
            key,
            verdict: "ok",
            result: { path: null },
            touched,
          });
        }
        posts.push(requestId);
        if (attempts.has(requestId)) return send(attempts.get(requestId));
        const answer = {
          requestId,
          key,
          verdict: "ok",
          result: { value: 42 },
          touched,
          evidence: observation,
        };
        if (body.mode === "drop") {
          if (posts.length === 1) {
            persistedBeforePost = (
              storedAction(dir, "drop")?.body.value as { steps?: unknown[] } | undefined
            )?.steps?.[0];
            originalPost.resolve(requestId);
          } else {
            executions++;
            attempts.set(requestId, answer);
          }
          response.destroy();
        } else if (body.mode === "cancel") {
          const started = { requestId, key, verdict: "started" };
          attempts.set(requestId, started);
          send(started);
          runningPost.resolve(requestId);
        } else if (key === "revit.context.summary") {
          expect(sentTarget).toEqual(target);
          send({
            requestId,
            key,
            verdict: "refused",
            code: "stale-fence",
            detail: "Opening changed",
            touched,
          });
        } else if (body.mode === "timeout") {
          send({
            requestId,
            key,
            verdict: "timed-out",
            code: BridgeWireCodes.TimedOutBeforeDispatch,
            touched,
          });
        } else if (body.mode === "failed") {
          send({
            requestId,
            key,
            verdict: "failed",
            code: "CommitReadbackFailed",
            touched: wrote,
            evidence: observation,
          });
        } else if (body.mode === "abandoned") {
          const abandoned = {
            requestId,
            key,
            verdict: "abandoned",
            code: "AbandonedStillRunning",
            touched: { kind: "unknown", reason: "cancelled-mid-effect" },
            evidence: observation,
          };
          attempts.set(requestId, abandoned);
          void allowLate.promise.then(() =>
            attempts.set(requestId, {
              ...abandoned,
              late: { ...answer, touched: wrote, settledUtc: "2026-12-07T01:23:45.0000000Z" },
            }),
          );
          send(abandoned);
          abandonedPost.resolve(requestId);
        } else {
          send({ ...answer, touched: { kind: "wrote", untrusted: true } });
        }
        return;
      }
      const [, , id, suffix] = path.split("/");
      const held = attempts.get(id);
      if (suffix === "cancel" && request.method === "POST" && held?.verdict === "started") {
        const cancelled = { ...held, verdict: "cancelled", touched };
        attempts.set(id, cancelled);
        send(cancelled);
      } else if (held && request.method === "GET") send(held);
      else send({ requestId: id, key: "", verdict: "refused", code: "op.unknown-request" });
    };
    void handle().catch((error) => {
      originalPost.reject(error);
      runningPost.reject(error);
      abandonedPost.reject(error);
      response.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Expected an ephemeral loopback port");
  try {
    const sessionId = (await computeBridgeSessionId({
      processId: nativeProcess.pid,
      processStartUtcUnixMs: 1000,
    }))!;
    await writeFile(
      join(dir, `${nativeProcess.pid}.json`),
      JSON.stringify({ ...endpointIdentity, port: address.port, token }),
    );
    const discovery = discoverSdkBridge(dir).pipe(
      Effect.provideService(SdkDriver, (args) =>
        Effect.sync(() => {
          expect(args).toEqual(sessionListArgv({ all: true }));
          return JSON.stringify({
            exitCode: 0,
            result: {
              processReadErrors: [],
              unreadableReceipts: [],
              sessions: [
                {
                  case: "controlled-active",
                  id: "sdk-wire-test",
                  process: nativeProcess,
                  year: 2026,
                  bridge: { bridge: "ready" },
                },
              ],
            },
          });
        }),
      ),
      Effect.provide(NodeServices.layer),
    );
    const journalContext = await settle(
      Layer.buildWithScope(
        ActionJournalService.live(null, stateFixture(dir), FetchHttpClient.layer),
        scope,
      ),
    );
    const journal = Context.get(journalContext, ActionJournalService);
    const bridgeScope = await settle(Scope.fork(scope));
    const bridge = Context.get(
      await settle(
        Layer.buildWithScope(RevitBridgeLive, bridgeScope).pipe(
          Effect.provide(journalContext),
          Effect.provideService(SdkBridgeDiscovery, discovery),
        ),
      ),
      RevitBridge,
    );
    const initial = Promise.withResolvers<void>();
    const reset = Promise.withResolvers<void>();
    bridge.subscribe((event) => {
      if (event.kind === "connected") initial.resolve();
      if (event.kind === "state-sync" && event.docTitle === "new") reset.resolve();
    });
    if (!(await settle(bridge.snapshot(sessionId))).connected) await initial.promise;
    expect(await settle(bridge.snapshot(sessionId))).toMatchObject({
      state: { activeDocumentTitle: "old", documentLineage: [{ lineageId: "saved" }] },
      modal: { title: "Save" },
    });
    journal.bindCommands({
      probe: async () => null,
      resolve: () =>
        command(
          {
            says: "Run SDK wire proof",
            needs: "nothing",
            effect: "command",
            dirties: [],
            input: z.object({ mode: z.string() }),
          },
          z.null(),
          {
            bind: async () => ({ effects: [] }),
            run: ({ admission }, execution) => {
              const key =
                admission.input.mode === "refused" ? "revit.context.summary" : "test.sdk.http";
              const input = admission.input.mode === "refused" ? {} : admission.input;
              return execution.step("native", key, input, (id) =>
                readBridge(
                  bridge,
                  admission.input.mode === "refused"
                    ? { session: sessionId, ...target }
                    : { session: sessionId, key: null },
                  key,
                  input,
                  id,
                ),
              );
            },
          },
        ),
    });
    const invoke = (mode: string) =>
      journal.invoke(
        { id: mode, key: "wire", target: { kind: "host" }, input: { mode } },
        { caller, basis: null },
      );

    // The last admission check refuses. It runs before the dispatch stamp, so nothing is stamped
    // and nothing is posted: the step is a proven no-send (ADR 0050 keeps a stamp once written).
    const originalRefusal = journal.dispatchRefusal.bind(journal);
    const refusal = vi.spyOn(journal, "dispatchRefusal").mockImplementation(async (id) => {
      const [row] = await journal.list(undefined, "before-post");
      return row?.steps.some((step) => step.id === id)
        ? { kind: "refused", message: "Admission changed before the SDK POST" }
        : originalRefusal(id);
    });
    const postsBefore = posts.length;
    try {
      await invoke("before-post");
      const result = await journal.wait("before-post");
      expect(result.steps[0]).toMatchObject({
        state: "failed",
        notDispatched: true,
        error: "Admission changed before the SDK POST",
      });
      expect(result.steps[0]).not.toHaveProperty("dispatchedAt");
      expect(posts).toHaveLength(postsBefore);
    } finally {
      refusal.mockRestore();
    }

    await invoke("drop");
    const originalId = await originalPost.promise;
    expect(persistedBeforePost).toMatchObject({
      id: originalId,
      dispatchedAt: expect.any(String),
      transport: "bridge",
      state: "running",
    });
    expect((await journal.wait("drop")).steps[0]).toMatchObject({
      id: originalId,
      state: "succeeded",
      result: { value: 42 },
      touched,
      nativeEvidence: observation,
    });
    expect(requests).toContain(`GET /op/${originalId}`);
    expect(posts).toEqual([originalId, originalId]);
    expect(executions).toBe(1);

    await invoke("bad");
    const bad = (await journal.wait("bad")).steps[0];
    expect(bad).toMatchObject({
      state: "unknown",
      bridgeReply: "invalid-touched",
      error: "Revit returned malformed touched or evidence data",
    });
    expect(bad).not.toHaveProperty("nativeEvidence");
    expect("touched" in bad ? bad.touched : undefined).not.toHaveProperty("untrusted");

    await invoke("cancel");
    const runningId = await runningPost.promise;
    expect(
      (
        await settle(
          bridge.invoke(
            "op.cancel",
            { requestId: runningId },
            null,
            undefined,
            { kind: "none" },
            undefined,
          ),
        )
      ).value,
    ).toMatchObject({ cancelled: true, requestId: runningId });
    expect(requests).toContain(`POST /op/${runningId}/cancel`);
    expect((await journal.wait("cancel")).steps[0]).toMatchObject({
      id: runningId,
      state: "cancelled",
    });

    await invoke("refused");
    expect((await journal.wait("refused")).steps[0]).toMatchObject({
      state: "failed",
      notDispatched: true,
      nativeOutcome: "stale-fence",
      error: "Opening changed",
      touched,
    });
    await invoke("timeout");
    expect((await journal.wait("timeout")).steps[0]).toMatchObject({
      state: "failed",
      status: 504,
      notDispatched: true,
      nativeOutcome: BridgeWireCodes.TimedOutBeforeDispatch,
      touched,
    });
    await invoke("failed");
    expect((await journal.wait("failed")).steps[0]).toMatchObject({
      state: "failed",
      nativeOutcome: "CommitReadbackFailed",
      touched: wrote,
      nativeEvidence: observation,
    });
    await invoke("abandoned");
    const abandonedId = await abandonedPost.promise;
    const abandoned = (await journal.wait("abandoned")).steps[0]!;
    expect(abandoned).toMatchObject({
      id: abandonedId,
      state: "unknown",
      nativeOutcome: "AbandonedStillRunning",
      touched: { kind: "unknown", reason: "cancelled-mid-effect" },
      nativeEvidence: observation,
    });
    allowLate.resolve();
    // A new invocation cannot reach the SDK until the abandoned attempt's GET settles the line.
    await journal.invoke(
      { id: "after-late", key: "wire", target: { kind: "host" }, input: { mode: "failed" } },
      { caller, basis: null },
    );
    expect((await journal.wait("after-late")).steps[0]).toMatchObject({
      state: "failed",
      touched: wrote,
    });
    expect(requests).toContain(`GET /op/${abandonedId}`);
    // Q1a (P29-CONTRACT.md A1/A2): a late valid terminal bridge reply settles the journal step.
    expect((await journal.list(undefined, "abandoned"))[0]?.steps[0]).toMatchObject({
      id: abandonedId,
      state: "succeeded",
      result: { value: 42 },
      touched: wrote,
      nativeEvidence: observation,
    });
    const settled: unknown = await (
      await fetch(`http://127.0.0.1:${address.port}/op/${abandonedId}`, {
        headers: { "x-pe-revit-token": token },
      })
    ).json();
    const recovered = await withFakeSdkCli(
      () =>
        sdkEnvelope({
          requestId: abandonedId,
          observation: {
            read: "observed",
            requestId: abandonedId,
            key: abandoned.key,
            door: "pe-revit/op-run",
            originalProcess: nativeProcess,
            terminal: "recorded",
            response: { state: "decoded", value: settled },
          },
        }),
      () => readNativeReceipt(abandoned, nativeProcess),
    );
    expect(recovered.step).toMatchObject({
      state: "succeeded",
      result: { value: 42 },
      touched: wrote,
      nativeEvidence: observation,
    });
    expect(recovered.evidence).toMatchObject({ settledUtc: "2026-12-07T01:23:45.0000000Z" });

    firstStream!.end();
    expect(await secondStream.promise).toBe("/events?incarnation=first&afterSeq=8");
    await reset.promise;
    expect(await settle(bridge.snapshot(sessionId))).toMatchObject({
      state: {
        activeDocumentTitle: "new",
        documentLineage: [],
        openDocuments: [{ title: "new", fence: { incarnationId: "second" } }],
      },
      modal: null,
    });
    await settle(Scope.close(bridgeScope, Exit.void));
    await streamClosed.promise;
  } finally {
    await settle(Scope.close(scope, Exit.void));
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("watcher removal mid-op stops polling dead port and keeps dispatched op and racing cancel honestly uncertain", async () => {
  const emptyRoot = await mkdtemp(join(tmpdir(), "pe-sdk-empty-root-"));
  const dir = await mkdtemp(join(tmpdir(), "pe-sdk-teardown-"));
  const scope = Scope.makeUnsafe();
  const dispatched = Promise.withResolvers<string>();
  const requests: string[] = [];
  let visible = true;
  let heldOpResponse: ServerResponse | undefined;
  const server = createServer((request, response) => {
    const handle = async () => {
      expect(request.headers["x-pe-revit-token"]).toBe(token);
      const path = request.url!;
      requests.push(`${request.method} ${path}`);
      if (path.startsWith("/events")) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        sendSnapshot(response, snapshot("first", 0, "work", false));
        return;
      }
      if (path === "/status") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            ...endpointIdentity,
            ok: true,
            sessionId: "sdk-teardown-test",
            executionOwners: [
              {
                assembly: "Pe.App",
                payload: hostOwnership.lane === "dev" ? "checkout" : "installed",
                sourceRoot: hostOwnership.sourceRoot,
                installedRoot: hostOwnership.installedRoot,
              },
            ],
          }),
        );
        return;
      }
      if (path === "/op/run") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const { requestId, key } = z
          .object({ requestId: z.uuid(), key: z.string() })
          .parse(JSON.parse(Buffer.concat(chunks).toString()));
        if (key === "project.home.get") {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(
            JSON.stringify({ requestId, key, verdict: "ok", result: { path: null }, touched }),
          );
          return;
        }
        heldOpResponse = response;
        dispatched.resolve(requestId);
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({ requestId: "", key: "", verdict: "refused", code: "op.unknown-request" }),
      );
    };
    void handle().catch((error) => {
      dispatched.reject(error);
      response.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Expected an ephemeral loopback port");
  try {
    const sessionId = (await computeBridgeSessionId({
      processId: nativeProcess.pid,
      processStartUtcUnixMs: 1000,
    }))!;
    await writeFile(
      join(dir, `${nativeProcess.pid}.json`),
      JSON.stringify({ ...endpointIdentity, port: address.port, token }),
    );
    // Exercise `;`-delimited multi-root scanning: first root is empty, second holds <pid>.json.
    const discovery = discoverSdkBridge(`${emptyRoot};${dir}`).pipe(
      Effect.provideService(SdkDriver, (args) =>
        Effect.sync(() => {
          expect(args).toEqual(sessionListArgv({ all: true }));
          return JSON.stringify({
            exitCode: 0,
            result: {
              processReadErrors: [],
              unreadableReceipts: [],
              sessions: visible
                ? [
                    {
                      case: "controlled-active",
                      id: "sdk-teardown-test",
                      process: nativeProcess,
                      year: 2026,
                      bridge: { bridge: "ready" },
                    },
                  ]
                : [],
            },
          });
        }),
      ),
      Effect.provide(NodeServices.layer),
    );
    const journalContext = await settle(
      Layer.buildWithScope(
        ActionJournalService.live(null, stateFixture(dir), FetchHttpClient.layer),
        scope,
      ),
    );
    const journal = Context.get(journalContext, ActionJournalService);
    const bridgeScope = await settle(Scope.fork(scope));
    const bridge = Context.get(
      await settle(
        Layer.buildWithScope(RevitBridgeLive, bridgeScope).pipe(
          Effect.provide(journalContext),
          Effect.provideService(SdkBridgeDiscovery, discovery),
        ),
      ),
      RevitBridge,
    );
    const connected = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    bridge.subscribe((event) => {
      if (event.kind === "connected") connected.resolve();
      if (event.kind === "disconnected") disconnected.resolve();
    });
    if (!(await settle(bridge.snapshot(sessionId))).connected) await connected.promise;

    journal.bindCommands({
      probe: async () => null,
      resolve: () =>
        command(
          {
            says: "Run hanging SDK op",
            needs: "nothing",
            effect: "command",
            dirties: [],
            input: z.object({ mode: z.string() }),
          },
          z.null(),
          {
            bind: async () => ({ effects: [] }),
            run: ({ admission }, execution) =>
              execution.step("native", "test.sdk.hang", admission.input, (id) =>
                readBridge(
                  bridge,
                  { session: sessionId, key: null },
                  "test.sdk.hang",
                  admission.input,
                  id,
                ),
              ),
          },
        ),
    });

    await journal.invoke(
      { id: "hang", key: "wire", target: { kind: "host" }, input: { mode: "hang" } },
      { caller, basis: null },
    );
    const opId = await dispatched.promise;

    // A cancel racing watcher teardown after POST /op/run must not falsely claim it never reached Revit.
    const cancelResult = settle(
      bridge.invoke("op.cancel", { requestId: opId }, null, undefined, { kind: "none" }, undefined),
    ).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    visible = false;
    const [, opEntry, cancelOutcome] = await Promise.all([
      disconnected.promise,
      journal.wait("hang"),
      cancelResult,
    ]);
    expect(opEntry.steps[0]).toMatchObject({
      id: opId,
      state: "unknown",
    });
    expect(cancelOutcome.ok).toBe(false);
    if (!cancelOutcome.ok) {
      expect(String(cancelOutcome.error)).toContain("Revit did not confirm cancellation");
      expect(String(cancelOutcome.error)).not.toContain("did not reach Revit");
    }

    const requestsAtTeardown = requests.length;
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(requests.length).toBe(requestsAtTeardown);

    await settle(Scope.close(bridgeScope, Exit.void));
  } finally {
    heldOpResponse?.destroy();
    await settle(Scope.close(scope, Exit.void));
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}, 15_000);

test("a refused SDK project.home.get is retried for the same open document", async () => {
  const scope = Scope.makeUnsafe();
  const sessionId = "project-home-retry";
  const frame = snapshot("home-retry", 0, "Office", false);
  const opening = frame.documents[0]!;
  const target = { key: opening.key, fence: opening.fence };
  const retryReceived = Promise.withResolvers<void>();
  const answerRetry = Promise.withResolvers<void>();
  const homeUpdated = Promise.withResolvers<void>();
  const reads: unknown[] = [];
  const server = createServer(async (request, response) => {
    if (request.url?.startsWith("/events")) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      sendSnapshot(response, frame);
      return;
    }
    if (request.url !== "/op/run") return void response.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    reads.push(JSON.parse(Buffer.concat(chunks).toString()));
    const first = reads.length === 1;
    if (!first) {
      retryReceived.resolve();
      await answerRetry.promise;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify(
        first
          ? { verdict: "refused" }
          : {
              verdict: "ok",
              result: { path: "Projects/Recovered" },
            },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Expected an ephemeral loopback port");
    const discovery = Effect.succeed({
      complete: true,
      unreadable: new Set<string>(),
      sessions: [
        {
          sessionId,
          sdkSessionId: null,
          processId: nativeProcess.pid,
          processStartUtc: nativeProcess.processStartUtc,
          processStartUtcUnixMs: 1000,
          year: 2026,
          instanceId: "home-retry",
          port: address.port,
          token,
        },
      ],
    });
    const bridge = Context.get(
      await settle(
        Layer.buildWithScope(RevitBridgeLive, scope).pipe(
          Effect.provideService(SdkBridgeDiscovery, discovery),
        ),
      ),
      RevitBridge,
    );
    bridge.subscribe((event) => {
      if (event.kind === "state-sync" && event.changedDocuments?.some((key) => key === opening.key))
        homeUpdated.resolve();
    });
    await retryReceived.promise;
    expect(
      (await settle(bridge.snapshot(sessionId))).state?.openDocuments[0]?.projectHome,
    ).toBeNull();
    expect(reads).toEqual([
      expect.objectContaining({ key: "project.home.get", target }),
      expect.objectContaining({ key: "project.home.get", target }),
    ]);
    answerRetry.resolve();
    await homeUpdated.promise;
    expect((await settle(bridge.snapshot(sessionId))).state?.openDocuments[0]?.projectHome).toBe(
      "Projects/Recovered",
    );
  } finally {
    answerRetry.resolve();
    await settle(Scope.close(scope, Exit.void));
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("SDK door carries via attribution, caches and refreshes projectHome, and refuses fence-less writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-sdk-home-via-"));
  const scope = Scope.makeUnsafe();
  let storedProjectHome: string | null = "Projects/Initial";
  const seenRuns: { key: string; via?: string }[] = [];
  const opening = snapshot("home-inc", 0, "Office", false).documents[0]!;
  const target = documentActTargetSchema.parse({ key: opening.key, fence: opening.fence });
  const server = createServer((request, response) => {
    const handle = async () => {
      const path = request.url!;
      if (path.startsWith("/events")) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        sendSnapshot(response, snapshot("home-inc", 0, "Office", false));
        return;
      }
      const send = (frame: unknown) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(frame));
      };
      if (path === "/status")
        return send({
          ...endpointIdentity,
          instanceId: "home-via",
          ok: true,
          sessionId: "sdk-home-via",
          executionOwners: [
            {
              assembly: "Pe.App",
              payload: hostOwnership.lane === "dev" ? "checkout" : "installed",
              sourceRoot: hostOwnership.sourceRoot,
              installedRoot: hostOwnership.installedRoot,
            },
          ],
        });
      if (path === "/op/run") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const payload = z
          .object({
            requestId: z.uuid(),
            key: z.string(),
            body: z.record(z.string(), z.unknown()),
            target: documentActTargetSchema.optional(),
            via: z.string().optional(),
          })
          .parse(JSON.parse(Buffer.concat(chunks).toString()));
        seenRuns.push({ key: payload.key, ...(payload.via ? { via: payload.via } : {}) });
        if (payload.key === "project.home.get") {
          return send({
            requestId: payload.requestId,
            key: payload.key,
            verdict: "ok",
            result: { path: storedProjectHome },
            touched,
          });
        }
        if (payload.key === "project.home.set") {
          storedProjectHome = String(payload.body.path);
          return send({
            requestId: payload.requestId,
            key: payload.key,
            verdict: "ok",
            result: { path: storedProjectHome, changed: true },
            touched: wrote,
          });
        }
        if (payload.key === "scripting.execute") {
          storedProjectHome = "Projects/AfterScript";
          return send({
            requestId: payload.requestId,
            key: payload.key,
            verdict: "ok",
            result: { status: "Succeeded" },
            touched: wrote,
          });
        }
        // Internal op requires `via` attribution, mirroring C# OpCallGate.
        if (payload.key === "revit.read.commands.list") {
          if (!payload.via)
            return send({
              requestId: payload.requestId,
              key: payload.key,
              verdict: "refused",
              code: "OperationRefused",
              detail: "Internal op requires via attribution.",
              touched,
            });
          return send({
            requestId: payload.requestId,
            key: payload.key,
            verdict: "ok",
            result: { commands: [] },
            touched,
          });
        }
        return send({
          requestId: payload.requestId,
          key: payload.key,
          verdict: "refused",
          code: "op.unknown-key",
          touched,
        });
      }
      response.writeHead(404).end();
    };
    void handle();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Expected an ephemeral loopback port");
  try {
    const sessionId = (await computeBridgeSessionId({
      processId: nativeProcess.pid,
      processStartUtcUnixMs: 1000,
    }))!;
    await writeFile(
      join(dir, `${nativeProcess.pid}.json`),
      JSON.stringify({ ...endpointIdentity, instanceId: "home-via", port: address.port, token }),
    );
    const discovery = discoverSdkBridge(dir).pipe(
      Effect.provideService(SdkDriver, () =>
        Effect.succeed(
          JSON.stringify({
            exitCode: 0,
            result: {
              processReadErrors: [],
              unreadableReceipts: [],
              sessions: [
                {
                  case: "controlled-active",
                  id: "sdk-home-via",
                  process: nativeProcess,
                  year: 2026,
                  bridge: { bridge: "ready" },
                },
              ],
            },
          }),
        ),
      ),
      Effect.provide(NodeServices.layer),
    );
    const journalContext = await settle(
      Layer.buildWithScope(
        ActionJournalService.live(null, stateFixture(dir), FetchHttpClient.layer),
        scope,
      ),
    );
    const bridge = Context.get(
      await settle(
        Layer.buildWithScope(RevitBridgeLive, scope).pipe(
          Effect.provide(journalContext),
          Effect.provideService(SdkBridgeDiscovery, discovery),
        ),
      ),
      RevitBridge,
    );

    const waitForProjectHome = async (expected: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const snap = await settle(bridge.snapshot(sessionId));
        if (snap.state?.openDocuments[0]?.projectHome === expected) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      const snap = await settle(bridge.snapshot(sessionId));
      expect(snap.state?.openDocuments[0]?.projectHome).toBe(expected);
    };

    // 1. projectHome populates automatically via project.home.get on snapshot.
    await waitForProjectHome("Projects/Initial");

    // 2. project.home.set updates the cached projectHome immediately.
    await settle(
      bridge.invoke(
        "project.home.set",
        { path: "Projects/Updated" },
        target,
        sessionId,
        { kind: "key", key: target.key },
        undefined,
      ),
    );
    expect((await settle(bridge.snapshot(sessionId))).state?.openDocuments[0]?.projectHome).toBe(
      "Projects/Updated",
    );

    // 3. scripting.execute refreshes projectHome from Revit afterward.
    await settle(
      bridge.invoke(
        "scripting.execute",
        { permissionMode: "WriteTransaction" },
        target,
        sessionId,
        { kind: "key", key: target.key },
        undefined,
      ),
    );
    await waitForProjectHome("Projects/AfterScript");

    // 4. Internal op fails without via and succeeds with via flowing on /op/run.
    const withoutVia = await settle(
      Effect.exit(
        bridge.invoke(
          "revit.read.commands.list",
          {},
          null,
          sessionId,
          { kind: "key", key: target.key },
          undefined,
        ),
      ),
    );
    expect(withoutVia._tag).toBe("Failure");
    const withVia = await catalogCommandContext.run("route:capabilities.find", () =>
      settle(
        bridge.invoke(
          "revit.read.commands.list",
          {},
          null,
          sessionId,
          { kind: "key", key: target.key },
          undefined,
        ),
      ),
    );
    expect(withVia.value).toEqual({ commands: [] });
    expect(seenRuns).toContainEqual({
      key: "revit.read.commands.list",
      via: "route:capabilities.find",
    });

    // 5. Fence-less document write is refused before reaching /op/run (W1-3C-P3).
    const runsBefore = seenRuns.length;
    const fenceless = await settle(
      Effect.exit(
        bridge.invoke(
          "project.home.set",
          { path: "Projects/ShouldFail" },
          null,
          sessionId,
          { kind: "key", key: target.key },
          undefined,
        ),
      ),
    );
    expect(fenceless._tag).toBe("Failure");
    if (fenceless._tag === "Failure")
      expect(JSON.stringify(fenceless.cause)).toContain("names no exact act");
    expect(seenRuns.length).toBe(runsBefore);
  } finally {
    await settle(Scope.close(scope, Exit.void));
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}, 15_000);
