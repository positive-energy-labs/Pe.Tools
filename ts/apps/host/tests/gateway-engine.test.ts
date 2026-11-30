import { createHash } from "node:crypto";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { DateTime, Deferred, Effect, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vite-plus/test";
import { SessionRef, type AgentModels } from "@pe/agent-contracts/pea-session";
import {
  openEngineOnSidecar,
  type EngineOptions,
  type SessionEngine,
} from "../src/engine/engine.ts";
import { makeGatewayModelReader, type GatewayModelRoute } from "../src/engine/gateway-models.ts";
import * as Rpc from "../src/engine/rpc.ts";
import type { ModelSelection, Projection } from "../src/engine/wire.ts";
import * as Engine from "../src/engine/engine.ts";
import * as GatewayModels from "../src/engine/gateway-models.ts";
import * as Production from "../src/engine/production.ts";
import * as ProviderHomes from "../src/t3-provider-homes.ts";
import { startHostEngine } from "../src/engine/background.ts";
import { hostState } from "../src/host-ownership.ts";
import { RunRegistry } from "../src/run-registry.ts";
import { effectTest } from "./effect-test.ts";

const workspaceRoot = "fixture-world";
const session = SessionRef.make("saved-thread");
const original = { instanceId: "codex", model: "gpt-5.6-sol" };
const replacement = { instanceId: "codex", model: "gpt-6.2-sol" };
const updatedAt = DateTime.makeUnsafe(0);
const threadMissing = Effect.fail({
  cause: { name: "ProjectionStoreThreadNotFoundError" },
});

const engineFixture = (
  gatewayCatalog?: EngineOptions["gatewayCatalog"],
  saved: typeof ModelSelection.Type | null = original,
) =>
  Effect.gen(function* () {
    const project = {
      id: "fixture-project",
      workspaceRoot,
      updatedAt,
      defaultModelSelection: saved,
    };
    const projection: typeof Projection.Type = {
      thread: {
        id: session,
        title: "Saved thread",
        modelSelection: original,
        updatedAt,
        archivedAt: null,
        lineage: { rootThreadId: session, parentThreadId: null, relationshipToParent: null },
        activeProviderThreadId: null,
        forkedFrom: null,
      },
      runs: [],
      attempts: [],
      messages: [],
      subagents: [],
      providerThreads: [],
      providerSessions: [],
      providerTurns: [],
      runtimeRequests: [],
      turnItems: [],
      visibleTurnItems: [],
    };
    const unused = () => Effect.die("Unexpected T3 RPC");
    const unusedStream = () => {
      throw new Error("Unexpected T3 stream");
    };
    const dispatch = vi.fn(unused);
    const get = vi.fn();
    get.mockImplementation(({ threadId }: { threadId: string }) =>
      threadId === session ? Effect.succeed(projection) : threadMissing,
    );
    const launch = vi.fn();
    launch.mockImplementation((input: unknown) => {
      const { threadId } = Schema.decodeUnknownSync(Schema.Struct({ threadId: SessionRef }))(input);
      return Effect.succeed({ threadId, projection });
    });
    const config = {
      providers: [
        {
          instanceId: "codex",
          enabled: true,
          models: [original, replacement].map(({ model }) => ({
            slug: model,
            name: model,
            ...(saved?.options
              ? {
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "reasoningEffort",
                        label: "Reasoning effort",
                        type: "select" as const,
                        options: [{ id: "high", label: "High" }],
                      },
                    ],
                  },
                }
              : {}),
          })),
        },
      ],
    };
    const fake: Effect.Success<ReturnType<typeof Rpc.connectT3>> = {
      "orchestration.subscribeShell": () =>
        Stream.make({
          kind: "snapshot" as const,
          snapshot: { snapshotSequence: 1, threads: [], archivedThreads: [], projects: [project] },
        }).pipe(Stream.concat(Stream.never)),
      "orchestration.subscribeThread": unusedStream,
      "orchestration.getArchivedShellSnapshot": () =>
        Effect.succeed({ snapshotSequence: 1, threads: [] }),
      "orchestration.getThreadProjection": get,
      "orchestration.dispatchCommand": dispatch,
      "orchestration.launchThread": launch,
      "projects.mutate": unused,
      "attachments.createUploadUrl": unused,
      "attachments.delete": unused,
      "server.getSettings": unused,
      "server.refreshProviders": unused,
      subscribeServerConfig: () =>
        Stream.make({ type: "snapshot" as const, config }).pipe(Stream.concat(Stream.never)),
      "server.updateSettings": unused,
      "server.getConfig": unused,
      "server.updateProvider": unused,
      "provider.install.subscribe": unusedStream,
      "provider.install.start": unused,
      "provider.install.cancel": unused,
      "provider.install.remove": unused,
      "provider.auth.subscribe": unusedStream,
      "provider.auth.start": unused,
      "provider.auth.cancel": unused,
      "provider.auth.logout": unused,
      "provider.auth.complete": unused,
      "provider.auth.respond": unused,
      settings: { getSettings: unused, updateSettings: unused },
    };
    const connection = vi.spyOn(Rpc, "connectT3").mockReturnValueOnce(Effect.succeed(fake));
    yield* Effect.addFinalizer(() => Effect.sync(() => connection.mockRestore()));
    const engine = yield* openEngineOnSidecar(
      { baseDir: "", workspaceRoot, ...(gatewayCatalog ? { gatewayCatalog } : {}) },
      { origin: "http://127.0.0.1", bearer: "fixture", pid: undefined },
    );
    return { engine, dispatch, get, launch, projection };
  });

const gateway = "https://gateway.test";
const routes = new Map<string, GatewayModelRoute>([
  ["codex", { endpoint: "/v1/responses", credential: "gateway-key" }],
]);
const storeRows = (models: readonly string[]) =>
  Response.json({
    data: models.map((id) => ({
      id,
      supported_endpoints: ["/v1/responses"],
      metadata: { provider: { id: "stored", requires_client_auth: false } },
    })),
  });

const firstCatalog = (engine: SessionEngine) =>
  Effect.scoped(
    Effect.gen(function* () {
      const catalog = yield* Deferred.make<AgentModels>();
      const release = engine.observeModels((next) => {
        if (!("error" in next)) Deferred.doneUnsafe(catalog, Effect.succeed(next));
      });
      yield* Effect.addFinalizer(() => Effect.sync(release));
      return yield* Deferred.await(catalog);
    }),
  );

effectTest("publishes and sends the first gateway model and refuses a stale stored model", () =>
  Effect.gen(function* () {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => storeRows([replacement.model]));
    yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()));
    const read = yield* makeGatewayModelReader();
    const applied = { routes, read: read(gateway) };
    const stale = yield* engineFixture(applied);
    expect((yield* firstCatalog(stale.engine)).defaultModel).toBeUndefined();
    const { engine, dispatch, launch } = yield* engineFixture(applied, null);
    expect(yield* firstCatalog(engine)).toEqual({
      defaultModel: replacement,
      models: [{ ...replacement, provider: "Codex", label: replacement.model, enabled: true }],
    });
    const draft = {
      draftRevision: "first",
      text: "Hello",
      attachments: [],
      context: {},
    } as const;
    expect(yield* engine.handle.send({ ...draft, session })).toEqual({
      ok: false,
      refusal: "refused",
      detail: "gpt-5.6-sol is unavailable. The gateway does not list the model.",
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();

    expect(yield* engine.handle.send({ ...draft, model: replacement })).toMatchObject({ ok: true });
    expect(launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ modelSelection: replacement }),
    );
  }),
);

effectTest("no applied gateway publishes the saved choice and launches the requested model", () =>
  Effect.gen(function* () {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected network request");
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()));
    const { engine, launch } = yield* engineFixture();
    expect(JSON.stringify(yield* firstCatalog(engine))).toBe(
      JSON.stringify({
        models: [original, replacement].map((model) => ({
          instanceId: model.instanceId,
          provider: "Codex",
          model: model.model,
          label: model.model,
          enabled: true,
        })),
        defaultModel: original,
      }),
    );
    expect(
      yield* engine.handle.send({
        text: "Hello",
        draftRevision: "direct",
        model: original,
        attachments: [],
        context: {},
      }),
    ).toMatchObject({ ok: true });
    expect(launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ modelSelection: original }),
    );
    expect(fetch).not.toHaveBeenCalled();
  }),
);

effectTest("an active model observer sees gateway changes without a T3 catalog frame", () =>
  Effect.gen(function* () {
    let rows = [replacement.model];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => storeRows(rows));
    yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()));
    const read = yield* makeGatewayModelReader();
    const { engine } = yield* engineFixture({ routes, read: read(gateway) }, null);
    const first = yield* Deferred.make<AgentModels>();
    const updated = yield* Deferred.make<AgentModels>();
    const unavailable = yield* Deferred.make<AgentModels>();
    const release = engine.observeModels((next) => {
      if ("error" in next) return;
      if (next.defaultModel?.model === replacement.model)
        Deferred.doneUnsafe(first, Effect.succeed(next));
      if (next.defaultModel?.model === original.model)
        Deferred.doneUnsafe(updated, Effect.succeed(next));
      if (!next.models.length) Deferred.doneUnsafe(unavailable, Effect.succeed(next));
    });
    yield* Effect.addFinalizer(() => Effect.sync(release));
    expect((yield* Deferred.await(first)).models.map(({ model }) => model)).toEqual([
      replacement.model,
    ]);
    rows = [original.model];
    yield* TestClock.adjust("55 seconds");
    expect(fetch).toHaveBeenCalledTimes(1);
    yield* TestClock.adjust("10 seconds");
    expect((yield* Deferred.await(updated)).models.map(({ model }) => model)).toEqual([
      original.model,
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);

    fetch.mockImplementation(async () => new Response(null, { status: 503 }));
    yield* TestClock.adjust("1 minute");
    expect(yield* Deferred.isDone(unavailable)).toBe(false);
    yield* TestClock.adjust("20 seconds");
    expect(yield* Deferred.await(unavailable)).toEqual({ models: [] });
    const reasons = yield* engine.gatewayModelReasons?.() ?? Effect.succeed(undefined);
    expect(reasons?.get("codex")).toBe("The gateway did not answer the model-list request.");
  }),
);

effectTest("recovers an accepted first send after a lost reply and a failed gateway reading", () =>
  Effect.gen(function* () {
    let reading = {
      gateway,
      models: [{ id: replacement.model, endpoints: ["/v1/responses"], requiresClientAuth: false }],
    } as
      | {
          gateway: string;
          models: { id: string; endpoints: string[]; requiresClientAuth: boolean }[];
        }
      | undefined;
    const read = vi.fn(() => reading);
    const { engine, get, launch, projection } = yield* engineFixture({
      routes,
      read: Effect.sync(read),
    });
    const draft = {
      text: "First prompt",
      draftRevision: "retry",
      model: replacement,
      attachments: [],
      context: {},
    } as const;
    launch.mockImplementationOnce((input: unknown) => {
      const { threadId, initialMessage } = Schema.decodeUnknownSync(
        Schema.Struct({
          threadId: SessionRef,
          initialMessage: Schema.Struct({ messageId: Schema.String, text: Schema.String }),
        }),
      )(input);
      get.mockImplementation(({ threadId: requested }: { threadId: string }) =>
        requested === threadId
          ? Effect.succeed({
              ...projection,
              thread: { ...projection.thread, id: threadId, modelSelection: replacement },
              messages: [
                {
                  id: initialMessage.messageId,
                  text: initialMessage.text,
                  runId: "accepted-run",
                  role: "user",
                  attachments: [],
                },
              ],
            })
          : threadMissing,
      );
      return Effect.fail({ message: "Connection lost after launch" });
    });
    expect(yield* engine.handle.send(draft)).toMatchObject({ ok: false, refusal: "unavailable" });
    const hash = (...parts: string[]) =>
      createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    const thread = hash("session", hash("send", "", draft.draftRevision));
    reading = undefined;
    read.mockClear();
    expect(yield* engine.handle.send(draft)).toEqual({
      ok: true,
      value: { session: thread, run: { thread, turn: "accepted-run" } },
    });
    expect(read).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(yield* engine.handle.send({ ...draft, text: "Other prompt" })).toMatchObject({
      ok: false,
      refusal: "stale",
    });
  }),
);

effectTest(
  "publishes the entire saved gateway choice including options and launches it when requested",
  () =>
    Effect.gen(function* () {
      const saved = { ...replacement, options: [{ id: "reasoningEffort", value: "high" }] };
      const read = Effect.succeed({
        gateway,
        models: [original, replacement].map(({ model }) => ({
          id: model,
          endpoints: ["/v1/responses"],
          requiresClientAuth: false,
        })),
      });
      const { engine, launch } = yield* engineFixture({ routes, read }, saved);
      const catalog = yield* firstCatalog(engine);
      expect(catalog.models[0]?.model).toBe(original.model);
      expect(catalog.defaultModel).toEqual(saved);
      expect(
        yield* engine.handle.send({
          text: "Hello",
          draftRevision: "saved",
          model: saved,
          attachments: [],
          context: {},
        }),
      ).toMatchObject({ ok: true });
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({ modelSelection: saved }));
    }),
);

effectTest("direct startup creates no gateway cache and writes only to remove managed ids", () =>
  Effect.gen(function* () {
    const { engine } = yield* engineFixture();
    const state = hostState().state;
    const codexConfig = {
      setupMode: "managed",
      homePath: join(state, "t3-provider-homes", "codex"),
      customModels: ["personal-model"],
    };
    let config: Record<string, Schema.Json> = codexConfig;
    const settings = () => ({
      providerInstances: {
        codex: { driver: "codex", config },
        claudeAgent: { driver: "claudeAgent", enabled: false },
        "pea-claude": {
          driver: "claudeAgent",
          displayName: "Claude",
          config: { homePath: join(state, "t3-provider-homes", "claude"), launchArgs: "fixture" },
        },
      },
    });
    const writes = vi.fn((_input: Parameters<typeof engine.settings.updateSettings>[0]) =>
      Effect.succeed(settings()),
    );
    const open = vi.spyOn(Engine, "openEngine").mockReturnValue(
      Effect.succeed({
        ...engine,
        settings: { getSettings: () => Effect.sync(settings), updateSettings: writes },
      }),
    );
    const homes = vi
      .spyOn(ProviderHomes, "registerT3ProviderHomes")
      .mockReturnValue(Effect.succeed({ claudeLaunchArgs: "fixture" }));
    const reader = vi.spyOn(GatewayModels, "makeGatewayModelReader");
    const production = Production.openHostEngine;
    const applied = {
      codex: { gateway: "", credential: "none" },
      claude: { gateway: "", credential: "none" },
      codexMode: "managed",
    } as const;
    const ready = yield* Deferred.make<void>();
    const start = vi
      .spyOn(Production, "openHostEngine")
      .mockImplementation((base, read) =>
        production(base, read, applied).pipe(Effect.tap(() => Deferred.succeed(ready, undefined))),
      );
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => storeRows([]));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        fetch.mockRestore();
        start.mockRestore();
        reader.mockRestore();
        homes.mockRestore();
        open.mockRestore();
      }),
    );

    const running = yield* startHostEngine("http://127.0.0.1");
    yield* Deferred.await(ready);
    expect(writes).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();

    config = {
      ...codexConfig,
      customModels: ["personal-model", "gpt-6.2-sol"],
      peaGatewayModelIds: ["gpt-6.2-sol"],
    };
    yield* production("http://127.0.0.1", running.gatewayModels, applied);
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        providerInstanceMutation: expect.objectContaining({
          instanceId: "codex",
          instance: { driver: "codex", config: codexConfig },
        }),
      }),
    );
    expect(reader).not.toHaveBeenCalled();

    yield* running.gatewayModels(gateway);
    yield* running.gatewayModels("https://other-gateway.test");
    expect(reader).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(RunRegistry.layer), Effect.provide(NodeServices.layer)),
);
