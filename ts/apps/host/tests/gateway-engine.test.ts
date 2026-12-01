import { createHash } from "node:crypto";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { DateTime, Deferred, Effect, Fiber, Queue, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi, type Mock } from "vite-plus/test";
import { SessionRef, type Lane, type Lanes } from "@pe/agent-contracts/pea-session";
import {
  openEngineOnSidecar,
  type EngineOptions,
  type SessionEngine,
} from "../src/engine/engine.ts";
import { makeGatewayModelReader, type GatewayModelRoute } from "../src/engine/gateway-models.ts";
import * as Rpc from "../src/engine/rpc.ts";
import { makeAgentSettingsDoor } from "../src/engine/agent-settings.ts";
import { laneRoutes, type LaneRoutes } from "../src/engine/lanes.ts";
import type { ModelSelection, Projection, Providers } from "../src/engine/wire.ts";
import * as Engine from "../src/engine/engine.ts";
import * as GatewayModels from "../src/engine/gateway-models.ts";
import * as Production from "../src/engine/production.ts";
import * as ProviderHomes from "../src/t3-provider-homes.ts";
import { startHostEngine } from "../src/engine/background.ts";
import { hostState } from "../src/host-ownership.ts";
import { RunRegistry } from "../src/run-registry.ts";
import { effectTest } from "./effect-test.ts";

const gateway = "https://gateway.test";
const fixtureRoutes = (throughGateway: boolean): LaneRoutes => ({
  codex: throughGateway
    ? { gateway, credential: "gateway-key" }
    : { gateway: "", credential: "subscription" },
  claude: { gateway: "", credential: "subscription" },
});
const choice = (
  { instanceId: _id, ...selection }: typeof ModelSelection.Type,
  throughGateway = true,
) => ({ ...selection, lane: laneRoutes(fixtureRoutes(throughGateway)).codex.lane.id });
const codex = (value: Lanes) => value.lanes.find(({ engine }) => engine === "codex")!;
const modelsOf = ({ state }: Lane) => (state.is === "ready" ? state.models : []);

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
  fixtureProviders?: readonly (typeof import("../src/engine/wire.ts").Providers.Type)[number][],
  selectedRoutes?: LaneRoutes,
  defaultChoice?: EngineOptions["defaultChoice"],
  readReports?: Stream.Stream<typeof Providers.Type>,
  refresh?: {
    (
      input: Parameters<
        Effect.Success<ReturnType<typeof Rpc.connectT3>>["server.refreshProviders"]
      >[0],
    ): Effect.Effect<{ providers: typeof Providers.Type }>;
  },
  createProject?: Mock,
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
      providers: fixtureProviders ?? [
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
    const thread = vi.fn(
      (): ReturnType<
        Effect.Success<ReturnType<typeof Rpc.connectT3>>["orchestration.subscribeThread"]
      > => Stream.never,
    );
    const fake: Effect.Success<ReturnType<typeof Rpc.connectT3>> = {
      "orchestration.subscribeShell": () =>
        Stream.make({
          kind: "snapshot" as const,
          snapshot: {
            snapshotSequence: 1,
            threads: [],
            archivedThreads: [],
            projects: createProject ? [] : [project],
          },
        }).pipe(Stream.concat(Stream.never)),
      "orchestration.subscribeThread": thread,
      "orchestration.getArchivedShellSnapshot": () =>
        Effect.succeed({ snapshotSequence: 1, threads: [] }),
      "orchestration.getThreadProjection": get,
      "orchestration.dispatchCommand": dispatch,
      "orchestration.launchThread": launch,
      "projects.mutate": createProject ?? unused,
      "attachments.createUploadUrl": unused,
      "attachments.delete": unused,
      "server.getSettings": unused,
      "server.refreshProviders": (refresh ?? unused) as Effect.Success<
        ReturnType<typeof Rpc.connectT3>
      >["server.refreshProviders"],
      subscribeServerConfig: () =>
        Stream.make({ type: "snapshot" as const, config }).pipe(
          Stream.concat(
            readReports
              ? readReports.pipe(
                  Stream.map((providers) => ({
                    type: "providerStatuses" as const,
                    payload: { providers },
                  })),
                )
              : Stream.never,
          ),
        ),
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
      {
        baseDir: "",
        workspaceRoot,
        routes: selectedRoutes ?? fixtureRoutes(Boolean(gatewayCatalog)),
        ...(defaultChoice
          ? { defaultChoice }
          : saved
            ? { defaultChoice: choice(saved, Boolean(gatewayCatalog)) }
            : {}),
        ...(gatewayCatalog ? { gatewayCatalog } : {}),
      },
      { origin: "http://127.0.0.1", bearer: "fixture", pid: undefined },
    );
    return { engine, dispatch, get, launch, projection, thread };
  });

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
      const catalog = yield* Deferred.make<Lanes>();
      const release = engine.observeLanes((next) => {
        if (!("error" in next) && codex(next).state.is !== "checking")
          Deferred.doneUnsafe(catalog, Effect.succeed(next));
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
    expect((yield* firstCatalog(stale.engine)).default).toBeUndefined();
    const { engine, dispatch, launch } = yield* engineFixture(applied, null);
    const first = yield* firstCatalog(engine);
    expect(first.default).toEqual(choice(replacement));
    const retiredDefault = yield* engineFixture(
      applied,
      null,
      undefined,
      undefined,
      choice(original, false),
    );
    expect((yield* firstCatalog(retiredDefault.engine)).default).toEqual(choice(replacement));
    expect(modelsOf(codex(first))).toEqual([
      { model: replacement.model, label: replacement.model },
    ]);
    const draft = {
      draftRevision: "first",
      text: "Hello",
      attachments: [],
      context: {},
    } as const;
    expect(yield* engine.handle.send({ ...draft, session })).toEqual({
      ok: false,
      refusal: "refused",
      detail: "This model or its options are no longer offered.",
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();

    expect(yield* engine.handle.send({ ...draft, model: choice(replacement) })).toMatchObject({
      ok: true,
    });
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
    const first = yield* firstCatalog(engine);
    expect(first.default).toEqual(choice(original, false));
    expect(modelsOf(codex(first))).toEqual(
      [original, replacement].map(({ model }) => ({ model, label: model })),
    );
    expect(
      yield* engine.handle.send({
        text: "Hello",
        draftRevision: "direct",
        model: choice(original, false),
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

effectTest(
  "replacing the lane, editing Settings, and a changed engine report clear prior send outcomes",
  () =>
    Effect.gen(function* () {
      const provider = {
        instanceId: "codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: original.model, name: "Fixture" }],
      };
      const updates = yield* Queue.unbounded<typeof Providers.Type>();
      const { engine, launch, projection, thread } = yield* engineFixture(
        undefined,
        original,
        [provider],
        undefined,
        undefined,
        Stream.fromQueue(updates),
      );
      const waitState = (check: (state: Lane["state"]) => boolean) =>
        Effect.scoped(
          Effect.gen(function* () {
            const done = yield* Deferred.make<void>();
            const stop = engine.observeLanes((reading) => {
              if (!("error" in reading) && check(codex(reading).state))
                Deferred.doneUnsafe(done, Effect.void);
            });
            yield* Effect.addFinalizer(() => Effect.sync(stop));
            yield* Deferred.await(done);
          }),
        );

      // `hidden` is the shape recorded in the 0.7.34 field export: the Claude program states the
      // reason in an assistant frame, then T3's terminal error replaces it with a generic one.
      const send = (revision: string, failed: boolean, hidden = false) =>
        Effect.gen(function* () {
          thread.mockImplementation(() => {
            const [{ initialMessage }] = launch.mock.lastCall as [
              { initialMessage: { messageId: string } },
            ];
            return Stream.make({
              kind: "snapshot",
              snapshotSequence: 2,
              projection: {
                ...projection,
                runs: [
                  {
                    id: revision,
                    ordinal: 1,
                    userMessageId: initialMessage.messageId,
                    status: failed ? "failed" : "completed",
                    startedAt: updatedAt,
                    completedAt: updatedAt,
                    providerThreadId: null,
                    activeAttemptId: null,
                    rootNodeId: null,
                  },
                ],
                turnItems: failed
                  ? [
                      ...(hidden
                        ? [
                            {
                              id: "reason",
                              ordinal: 1,
                              threadId: session,
                              runId: revision,
                              type: "assistant_message",
                              status: "completed" as const,
                              title: null,
                              nativeItemRef: null,
                              text: "Credit balance is too low",
                            },
                          ]
                        : []),
                      {
                        id: "fail",
                        ordinal: 2,
                        threadId: session,
                        runId: revision,
                        type: "error",
                        status: "failed" as const,
                        title: null,
                        nativeItemRef: null,
                        failure: hidden
                          ? {
                              class: "provider_error",
                              code: "api_error_400",
                              message: "Claude gave up after repeated API errors.",
                              retryable: null,
                            }
                          : { code: "api_error_402", message: "Credit balance is too low" },
                      },
                    ]
                  : [],
              },
            }).pipe(Stream.concat(Stream.never));
          });
          const outcome = yield* engine.handle.send({
            model: choice(original, false),
            draftRevision: revision,
            text: revision,
            context: {},
            attachments: [],
          });
          expect(outcome.ok).toBe(true);
        });

      const waitCredit = waitState((state) => state.is === "needs" && state.act === "check-again");
      yield* send("refused", true);
      yield* waitCredit;
      const nextRoute = yield* engineFixture(undefined, null, [provider], {
        ...fixtureRoutes(false),
        codex: { gateway: "", credential: "personal-key" },
      });
      const replacementLane = codex(yield* firstCatalog(nextRoute.engine));
      expect(replacementLane.id).not.toBe(choice(original, false).lane);
      expect(replacementLane.state.is).toBe("ready");
      const saved = { providerInstances: { codex: { driver: "codex", enabled: true } } };
      const settings = yield* makeAgentSettingsDoor(
        { getSettings: () => Effect.succeed(saved), updateSettings: () => Effect.succeed(saved) },
        () => ({ ...engine.providers, list: () => Effect.succeed([]) }),
      );
      yield* settings.act({
        kind: "name-provider",
        instanceId: choice(original, false).lane,
        name: "Office Codex",
      });
      yield* waitState((state) => state.is === "ready");

      yield* send("refused-again", true, true);
      yield* waitState(
        (state) => state.is === "needs" && state.what.startsWith("Credit balance is too low"),
      );
      yield* Queue.offer(updates, [{ ...provider, auth: { status: "unauthenticated" } }]);
      yield* waitState((state) => state.is === "needs" && state.act === "sign-in");
      yield* Queue.offer(updates, [provider]);
      yield* waitState((state) => state.is === "ready");

      yield* send("succeeded", false);
      yield* Queue.offer(updates, [{ ...provider, models: [] }]);
      // The confirmed model can still be sent after it disappears from the catalog.
      yield* waitState((state) => state.is === "checking" || state.is === "ready");
      yield* Queue.offer(updates, [{ ...provider, models: [], installed: false }]);
      yield* waitState((state) => state.is === "needs" && state.act === "install");
      yield* Queue.offer(updates, [provider]);
      yield* waitState((state) => state.is === "ready");
    }),
);

effectTest("an active model observer sees gateway changes without a T3 catalog frame", () =>
  Effect.gen(function* () {
    let rows = [replacement.model];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => storeRows(rows));
    yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()));
    const read = yield* makeGatewayModelReader();
    const { engine } = yield* engineFixture({ routes, read: read(gateway) }, null);
    const first = yield* Deferred.make<Lanes>();
    const updated = yield* Deferred.make<Lanes>();
    const unavailable = yield* Deferred.make<Lanes>();
    const release = engine.observeLanes((next) => {
      if ("error" in next) return;
      if (next.default?.model === replacement.model)
        Deferred.doneUnsafe(first, Effect.succeed(next));
      if (next.default?.model === original.model)
        Deferred.doneUnsafe(updated, Effect.succeed(next));
      if (codex(next).state.is === "needs") Deferred.doneUnsafe(unavailable, Effect.succeed(next));
    });
    yield* Effect.addFinalizer(() => Effect.sync(release));
    expect(modelsOf(codex(yield* Deferred.await(first))).map(({ model }) => model)).toEqual([
      replacement.model,
    ]);
    rows = [original.model];
    yield* TestClock.adjust("55 seconds");
    expect(fetch).toHaveBeenCalledTimes(1);
    yield* TestClock.adjust("10 seconds");
    expect(modelsOf(codex(yield* Deferred.await(updated))).map(({ model }) => model)).toEqual([
      original.model,
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);

    fetch.mockImplementation(async () => new Response(null, { status: 503 }));
    yield* TestClock.adjust("1 minute");
    expect(yield* Deferred.isDone(unavailable)).toBe(false);
    yield* TestClock.adjust("20 seconds");
    expect(codex(yield* Deferred.await(unavailable)).state).toEqual({
      is: "needs",
      act: "check-again",
      what: "The gateway did not answer the model-list request.",
    });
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
      model: choice(replacement),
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
      expect(modelsOf(codex(catalog))[0]?.model).toBe(original.model);
      expect(catalog.default).toEqual(choice(saved));
      expect(
        yield* engine.handle.send({
          text: "Hello",
          draftRevision: "saved",
          model: choice(saved),
          attachments: [],
          context: {},
        }),
      ).toMatchObject({ ok: true });
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({ modelSelection: saved }));
    }),
);

effectTest("a missing program blocks launch and unmanaged engines never offer models", () =>
  Effect.gen(function* () {
    const model = { slug: original.model, name: original.model };
    const { engine, launch } = yield* engineFixture(undefined, null, [
      { instanceId: "codex", enabled: true, installed: false, models: [model] },
      { instanceId: "other-codex", enabled: true, installed: true, models: [model] },
      { instanceId: "other-claude", enabled: true, installed: true, models: [model] },
    ]);
    const reading = yield* firstCatalog(engine);
    expect(reading.lanes.map(({ engine }) => engine)).toEqual(["codex", "claude"]);
    const state = codex(reading).state;
    expect(state).toEqual({ is: "needs", act: "install", what: "Codex is not installed." });
    const draft = { draftRevision: "missing", text: "Hello", attachments: [], context: {} };
    expect(yield* engine.handle.send({ ...draft, model: choice(original, false) })).toEqual({
      ok: false,
      refusal: "refused",
      detail: "Codex is not installed.",
    });
    expect(launch).not.toHaveBeenCalled();
  }),
);

effectTest("an existing chat explains why it cannot send during the first check", () =>
  Effect.gen(function* () {
    const { engine, dispatch } = yield* engineFixture(undefined, original, []);
    const outcome = yield* engine.handle.send({
      session,
      draftRevision: "first-check",
      text: "Hello",
      attachments: [],
      context: {},
    });
    expect(outcome).toEqual({
      ok: false,
      refusal: "refused",
      detail: "Pea is still checking Codex. Try again in a moment.",
    });
    expect(dispatch).not.toHaveBeenCalled();
  }),
);

effectTest("Check again asks T3 for a fresh report and reads checking while it waits", () =>
  Effect.gen(function* () {
    const requested = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const report = { instanceId: "codex", enabled: true, installed: false, models: [] };
    const ready = { ...report, installed: true, models: [{ slug: original.model, name: "Codex" }] };
    const refresh = vi.fn(() =>
      Deferred.succeed(requested, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
        Effect.as({ providers: [ready] }),
      ),
    );
    const { engine } = yield* engineFixture(
      undefined,
      original,
      [report],
      undefined,
      undefined,
      undefined,
      refresh,
    );
    const catalog = yield* firstCatalog(engine);
    const settings = yield* makeAgentSettingsDoor(
      {
        getSettings: () => Effect.succeed({ providerInstances: { codex: { driver: "codex" } } }),
        updateSettings: () => Effect.die("Unexpected settings write"),
      },
      () => ({ ...engine.providers, list: () => Effect.succeed([]) }),
    );
    const states: string[] = [];
    const release = engine.observeLanes((reading) => {
      if (!("error" in reading)) states.push(codex(reading).state.is);
    });
    yield* Effect.addFinalizer(() => Effect.sync(release));
    const retry = yield* Effect.forkScoped(
      settings.act({ kind: "check-again", instanceId: codex(catalog).id }),
    );
    // Finish on either the refresh request or a completed act, so a no-op fails without a timeout.
    yield* Effect.raceFirst(Deferred.await(requested), Fiber.join(retry));
    expect(refresh).toHaveBeenCalledWith({
      instanceId: "codex",
      fresh: true,
      workspaceSnapshotsOnDemand: true,
    });
    expect(states).toEqual(["needs", "checking"]);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(retry);
    expect(states.at(-1)).toBe("ready");
  }),
);

effectTest("keyless Claude uses gateway model evidence ahead of its signed-out report", () =>
  Effect.gen(function* () {
    const selectedRoutes = {
      ...fixtureRoutes(false),
      claude: { gateway, credential: "gateway-key" },
    } as const;
    const model = "claude-fixture";
    const lane = laneRoutes(selectedRoutes)["pea-claude"].lane.id;
    const { engine, get, launch, projection } = yield* engineFixture(
      {
        routes: new Map([["pea-claude", { endpoint: "/v1/messages", credential: "gateway-key" }]]),
        read: Effect.succeed({
          gateway,
          models: [{ id: model, endpoints: ["/v1/messages"], requiresClientAuth: false }],
        }),
      },
      null,
      [
        {
          instanceId: "pea-claude",
          enabled: true,
          installed: true,
          availability: "unavailable",
          auth: { status: "unauthenticated" },
          models: [{ slug: model, name: "Fixture Claude" }],
        },
      ],
      selectedRoutes,
    );

    const catalog = yield* Deferred.make<Lanes>();
    const release = engine.observeLanes((next) => {
      if (
        !("error" in next) &&
        next.lanes.some((row) => row.id === lane && row.state.is === "ready")
      )
        Deferred.doneUnsafe(catalog, Effect.succeed(next));
    });
    yield* Effect.addFinalizer(() => Effect.sync(release));
    expect((yield* Deferred.await(catalog)).default).toEqual({ lane, model });
    launch.mockImplementationOnce(({ threadId, initialMessage }) => {
      const answer = {
        id: "claude-answer",
        ordinal: 1,
        threadId,
        runId: "claude-fixture-run",
        type: "assistant_message",
        status: "completed",
        title: null,
        nativeItemRef: null,
        text: "Claude fixture answered through the gateway",
      } as const;
      const replied = {
        ...projection,
        thread: {
          ...projection.thread,
          id: threadId,
          modelSelection: { instanceId: "pea-claude", model },
        },
        messages: [
          {
            id: initialMessage.messageId,
            role: "user" as const,
            text: "Hello",
            runId: "claude-fixture-run",
            attachments: [],
          },
        ],
        turnItems: [answer],
        visibleTurnItems: [{ position: 1, visibility: "local" as const, item: answer }],
      };
      get.mockReturnValue(Effect.succeed(replied));
      return Effect.succeed({ threadId, projection: replied });
    });
    const result = yield* engine.handle.send({
      draftRevision: "claude-gateway",
      text: "Hello",
      attachments: [],
      context: {},
      model: { lane, model },
    });
    expect(result).toMatchObject({ ok: true, value: { run: { turn: "claude-fixture-run" } } });
    if (!result.ok) throw new Error(result.detail);
    expect((yield* engine.readSession(result.value.session)).items).toContainEqual(
      expect.objectContaining({
        kind: "assistant",
        text: "Claude fixture answered through the gateway",
      }),
    );
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ modelSelection: { instanceId: "pea-claude", model } }),
    );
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
    let unmanaged = false;
    const settings = () => ({
      ...(unmanaged
        ? {
            projectSettingsOverrides: {
              project: {
                defaultAutoPull: true,
                providerInstances: { office: { enabled: true }, codex: { enabled: true } },
              },
            },
          }
        : {}),
      providerInstances: {
        ...(unmanaged ? { office: { driver: "cursor", enabled: true } } : {}),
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

    writes.mockClear();
    config = codexConfig;
    unmanaged = true;
    yield* production("http://127.0.0.1", running.gatewayModels, applied);
    expect(writes.mock.calls.map(([request]) => request)).toEqual([
      {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: "office",
          instance: { driver: "cursor", enabled: false },
        },
      },
      {
        patch: {
          projectSettingsOverrides: {
            project: {
              defaultAutoPull: true,
              providerInstances: { office: { enabled: false }, codex: { enabled: true } },
            },
          },
        },
      },
    ]);

    yield* running.gatewayModels(gateway);
    yield* running.gatewayModels("https://other-gateway.test");
    expect(reader).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(RunRegistry.layer), Effect.provide(NodeServices.layer)),
);

effectTest("a late refresh reply cannot bring back a provider the engine removed", () =>
  Effect.gen(function* () {
    const installed = {
      instanceId: "codex",
      enabled: true,
      installed: true,
      models: [{ slug: original.model, name: "Codex" }],
    };
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const observed = yield* Queue.unbounded<Lane["state"]>();
    const reports = yield* Queue.unbounded<typeof Providers.Type>();
    const { engine } = yield* engineFixture(
      undefined,
      original,
      [installed],
      undefined,
      undefined,
      Stream.fromQueue(reports),
      () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as({ providers: [installed] }),
        ),
    );
    yield* firstCatalog(engine);
    const stop = engine.observeLanes((reading) => {
      if (!("error" in reading)) Queue.offerUnsafe(observed, codex(reading).state);
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    yield* Queue.take(observed);
    const refresh = yield* Effect.forkScoped(
      engine.providers.act({ kind: "refresh-provider", instanceId: "codex" }, "codex"),
    );
    yield* Deferred.await(started);
    expect((yield* Queue.take(observed)).is).toBe("checking");
    yield* Queue.offer(reports, []);
    expect((yield* Queue.take(observed)).is).toBe("checking");
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(refresh);
    expect((yield* Queue.take(observed)).is).not.toBe("ready");
  }),
);

effectTest("a send still creating its project is refused when its lane is disabled meanwhile", () =>
  Effect.gen(function* () {
    const report = {
      instanceId: "codex",
      enabled: true,
      installed: true,
      models: [{ slug: original.model, name: "Fixture" }],
    };
    const reports = yield* Queue.unbounded<typeof Providers.Type>();
    const off = yield* Deferred.make<void>();
    const creating = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const createProject = vi.fn().mockImplementation(() =>
      Deferred.succeed(creating, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
        Effect.as({
          id: "fixture-project",
          workspaceRoot,
          updatedAt,
          defaultModelSelection: original,
        }),
      ),
    );
    const { engine, launch } = yield* engineFixture(
      undefined,
      original,
      [report],
      undefined,
      undefined,
      Stream.fromQueue(reports),
      undefined,
      createProject,
    );
    yield* firstCatalog(engine);
    const stop = engine.observeLanes((reading) => {
      if (!("error" in reading) && codex(reading).state.is === "off")
        Deferred.doneUnsafe(off, Effect.void);
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    const pending = yield* Effect.forkScoped(
      engine.handle.send({
        model: choice(original, false),
        draftRevision: "project",
        text: "Hello",
        context: {},
        attachments: [],
      }),
    );
    yield* Deferred.await(creating);
    yield* Queue.offer(reports, [{ ...report, enabled: false }]);
    yield* Deferred.await(off);
    yield* Deferred.succeed(finish, undefined);
    expect(yield* Fiber.join(pending)).toMatchObject({ ok: false, detail: "Codex is disabled." });
    expect(launch).not.toHaveBeenCalled();
  }),
);
