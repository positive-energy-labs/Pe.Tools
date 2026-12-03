import { NodeServices } from "@effect/platform-node";
import { LaneId, SessionRef, type Lane, type Lanes } from "@pe/agent-contracts/pea-session";
import { readCredential } from "@pe/host-contracts/credential-read";
import { DateTime, Deferred, Effect, Exit, Fiber, Queue, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, vi, type Mock } from "vite-plus/test";
import { mkdtempSync, stateFixture, stateMachine } from "../../../tests/isolated-home/storage.ts";
import { makeAgentSettingsDoor } from "../src/engine/agent-settings.ts";
import { startHostEngine } from "../src/engine/background.ts";
import { deliveryReceiptKind, deliveryReceipts } from "../src/engine/delivery-receipts.ts";
import { makeEngineDiagnostics, setSendAuditSink } from "../src/engine/diagnostic.ts";
import type { EngineOptions } from "../src/engine/engine.ts";
import { openEngineOnSidecar, type SessionEngine } from "../src/engine/engine.ts";
import { makeGatewayModelReader, type GatewayReading } from "../src/engine/gateway-models.ts";
import { inferenceDerivations } from "../src/engine/inference-secrets.ts";
import { laneRoute, randomPersonalRevision, type AppliedLanes } from "../src/engine/lanes.ts";
import {
  payerRecordSink,
  payerRecordsKind,
  readPayerRecords,
} from "../src/engine/payer-records.ts";
import * as Production from "../src/engine/production.ts";
import * as Rpc from "../src/engine/rpc.ts";
import type { ModelSelection, Projection, Providers } from "../src/engine/wire.ts";
import { LocalBrowserSend, RunRegistry } from "../src/run-registry.ts";
import { captureLogs, effectTest } from "./effect-test.ts";
import { fixtureGatewayLane } from "./fixtures/t3-engine/provider.ts";

const gateway = "https://gateway.test";
effectTest("an unavailable engine logs other for a model received without a catalog", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const starting = vi.spyOn(Production, "openHostEngine").mockReturnValue(Effect.never);
    yield* Effect.addFinalizer(() => Effect.sync(() => starting.mockRestore()));
    const { engine } = yield* startHostEngine("http://127.0.0.1:1");
    const marker = "opaque-model-not-in-a-catalog-fixture";
    const draft = {
      draftRevision: "no-catalog",
      delivery: { kind: "send" as const },
      text: "Fixture",
      attachments: [],
      context: {},
    };
    const outcome = yield* engine.handle.send({
      ...draft,
      model: { lane: LaneId.make("fake-setup-identifier"), model: marker },
    });
    expect(outcome.ok).toBe(false);
    yield* engine.handle.send({ ...draft, session: SessionRef.make("fake-session-identifier") });
    yield* engine.handle.setModel({ lane: LaneId.make("fake-default-identifier"), model: marker });
    const output = JSON.stringify(logs.lines);
    expect(output.includes(marker)).toBe(false);
    expect(output).not.toMatch(/fake-(session|setup|default)-identifier/);
    const event = logs.lines
      .flatMap(({ message }) => (Array.isArray(message) ? message : [message]))
      .find((line) => typeof line === "string" && line.startsWith('Pea {"event":"send"'));
    expect(JSON.parse(String(event).slice(4))).toMatchObject({
      model: "other",
      cause: "engine-unavailable",
    });
  }).pipe(
    Effect.provide(logs.layer),
    Effect.provide(RunRegistry.layer),
    Effect.provide(NodeServices.layer),
  );
});
const directCodex = laneRoute("codex", { gateway: "", credential: "subscription" });
const gatewayCodex = fixtureGatewayLane("codex", gateway, "gateway-key");
const directClaude = laneRoute("claude", { gateway: "", credential: "subscription" });
const choice = (
  { instanceId: _id, ...selection }: typeof ModelSelection.Type,
  throughGateway = true,
) => ({ ...selection, lane: (throughGateway ? gatewayCodex : directCodex).lane.id });
const codex = (value: Lanes) => value.lanes.find(({ engine }) => engine === "codex")!;
const modelsOf = ({ state }: Lane) => (state.is === "ready" ? state.models : []);

const workspaceRoot = "fixture-world";
const session = SessionRef.make("saved-thread");
const original = { instanceId: directCodex.instanceId, model: "gpt-5.6-sol" };
const replacement = { instanceId: directCodex.instanceId, model: "gpt-6.2-sol" };
const updatedAt = DateTime.makeUnsafe(0);
const threadMissing = Effect.fail({
  cause: { name: "ProjectionStoreThreadNotFoundError" },
});

const engineFixture = (
  gatewayCatalog?: { read: Effect.Effect<GatewayReading | undefined> },
  saved: typeof ModelSelection.Type | null = original,
  fixtureProviders?: readonly (typeof import("../src/engine/wire.ts").Providers.Type)[number][],
  selectedRoutes?: AppliedLanes,
  defaultChoice?: Lanes["default"],
  readReports?: Stream.Stream<typeof Providers.Type>,
  refresh?: {
    (
      input: Parameters<
        Effect.Success<ReturnType<typeof Rpc.connectT3>>["server.refreshProviders"]
      >[0],
    ): Effect.Effect<{ providers: typeof Providers.Type }>;
  },
  createProject?: Mock,
  fence?: Mock,
  browserSend?: EngineOptions["browserSend"],
  payerRecord?: EngineOptions["payerRecord"],
) =>
  Effect.gen(function* () {
    const reading = gatewayCatalog ? yield* gatewayCatalog.read : undefined;
    const configured = selectedRoutes ?? [
      gatewayCatalog ? gatewayCodex : directCodex,
      directClaude,
    ];
    const lanes = configured.map((lane) => (lane.gatewayRoute ? { ...lane, reading } : lane));
    const codexId =
      lanes.find(({ lane }) => lane.engine === "codex")?.instanceId ?? directCodex.instanceId;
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
        modelSelection: { ...original, instanceId: codexId },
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
    const dispatch = vi.fn().mockImplementation(unused);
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
      providers: (
        fixtureProviders ?? [
          {
            instanceId: codexId,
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
        ]
      ).map((row) => ({ installed: true, ...row })),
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
      "server.refreshProviders": vi.fn().mockImplementation(refresh ?? unused),
      subscribeServerConfig: () =>
        Stream.make({ type: "snapshot" as const, config }).pipe(
          Stream.concat(
            readReports
              ? readReports.pipe(
                  Stream.map((providers) => ({
                    type: "providerStatuses" as const,
                    payload: { providers: providers.map((row) => ({ installed: true, ...row })) },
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
    const baseDir = mkdtempSync(join(tmpdir(), "pe-gateway-engine-"));
    const engine = yield* openEngineOnSidecar(
      {
        baseDir,
        receiptRoot: stateFixture(baseDir),
        payerRecord,
        workspaceRoot,
        lanes,
        browserSend,
        ...(fence ? { bindRuns: () => Effect.succeed({ closePeRunAuthority: fence }) } : {}),
        ...(defaultChoice
          ? { defaultChoice }
          : saved
            ? { defaultChoice: choice(saved, Boolean(gatewayCatalog)) }
            : {}),
      },
      {
        origin: "http://127.0.0.1",
        bearer: readCredential("fixture:gateway-engine.test:0", () => "fixture-sidecar-access"),
        pid: undefined,
        environment: "fixture-env",
      },
    );
    return { engine, dispatch, get, launch, projection, thread, baseDir };
  });

for (const finishes of [true, false]) {
  effectTest(
    finishes
      ? "a turn that finishes during interrupt admission never loses authority"
      : "an engine refusal of the atomic interrupt never closes authority",
    () =>
      Effect.gen(function* () {
        const fence = vi.fn(() => Effect.void);
        const { engine, dispatch, get, projection } = yield* engineFixture(
          undefined,
          original,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          fence,
        );
        yield* firstCatalog(engine);
        const attempt = "observed-attempt";
        const run = { thread: session, turn: "observed-run" };
        const active = {
          id: run.turn,
          ordinal: 1,
          status: "running" as const,
          userMessageId: "original-message",
          startedAt: updatedAt,
          completedAt: null,
          providerThreadId: "native",
          activeAttemptId: attempt,
          rootNodeId: "root",
        };
        get.mockReturnValue(
          Effect.succeed({
            ...projection,
            runs: [active],
            providerTurns: [
              {
                id: "provider-turn",
                providerThreadId: "native",
                runAttemptId: attempt,
                nativeTurnRef: null,
                status: "running",
              },
            ],
          }),
        );
        if (finishes) {
          get.mockReturnValueOnce(get.getMockImplementation()!({ threadId: session }));
          get.mockReturnValueOnce(
            Effect.succeed({
              ...projection,
              runs: [
                {
                  ...active,
                  status: "completed",
                  completedAt: updatedAt,
                },
              ],
            }),
          );
        }
        dispatch.mockReturnValue(Effect.fail({ _tag: "OrchestrationV2DispatchCommandError" }));
        const draft = {
          session,
          draftRevision: "replacement",
          text: "Follow up",
          attachments: [],
          context: {},
        };
        const outcome = yield* engine.handle.send({
          ...draft,
          delivery: { kind: "interrupt", run, attempt },
        });
        expect(outcome).toMatchObject({ ok: false, refusal: finishes ? "stale" : "unavailable" });
        expect(fence).not.toHaveBeenCalled();
        if (finishes) expect(dispatch).not.toHaveBeenCalled();
        else {
          expect(dispatch).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              type: "message.dispatch",
              dispatchMode: { type: "restart_active", targetRunId: run.turn },
            }),
          );
          expect(
            yield* engine.handle.send({ ...draft, delivery: { kind: "queue" } }),
          ).toMatchObject({
            ok: false,
            refusal: "unavailable",
            detail: expect.stringContaining("could not confirm"),
          });
          expect(dispatch).toHaveBeenCalledTimes(1);
        }
      }),
  );
}

effectTest("Resume reports an unavailable setup and leaves the held message queued", () =>
  Effect.gen(function* () {
    const { engine, dispatch, get, projection } = yield* engineFixture(undefined, original);
    const queued = {
      id: "held-queue-run",
      ordinal: 1,
      status: "queued" as const,
      queueHeld: true,
      userMessageId: "held-message",
      startedAt: null,
      completedAt: null,
      providerThreadId: null,
      activeAttemptId: null,
      rootNodeId: null,
    };
    get.mockReturnValue(
      Effect.succeed({
        ...projection,
        runs: [queued],
        messages: [
          {
            id: queued.userMessageId,
            runId: queued.id,
            role: "user",
            createdBy: "user",
            text: "Keep me queued",
            attachments: [],
          },
        ],
      }),
    );
    engine.replaceLanes([]);
    expect(yield* engine.handle.organize({ session, act: { kind: "resumeQueue" } })).toMatchObject({
      ok: false,
      refusal: "refused",
      detail: expect.stringContaining("setup is unavailable"),
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect((yield* engine.readSession(session)).queued).toMatchObject([
      { run: { thread: session, turn: queued.id }, held: true, text: "Keep me queued" },
    ]);
  }),
);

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

effectTest("resuming a usage-limited turn writes one payer attempt for the continuation", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const { engine, dispatch, get, projection } = yield* engineFixture();
    yield* firstCatalog(engine);
    dispatch.mockReturnValue(Effect.succeed({ sequence: 1 }));
    const failed = {
      id: "failed-run",
      ordinal: 1,
      status: "failed" as const,
      queueHeld: false,
      userMessageId: "failed-message",
      startedAt: updatedAt,
      completedAt: updatedAt,
      providerThreadId: null,
      activeAttemptId: null,
      rootNodeId: null,
    };
    const held = {
      ...failed,
      id: "held-run",
      ordinal: 2,
      status: "queued" as const,
      queueHeld: true,
      userMessageId: "held-message",
      startedAt: null,
      completedAt: null,
    };
    const error = {
      id: "usage-limit",
      ordinal: 1,
      threadId: session,
      runId: failed.id,
      type: "error",
      status: "failed" as const,
      title: null,
      nativeItemRef: null,
      failure: { class: "usage_limit", message: "Fixture usage limit" },
    };
    get.mockReturnValue(
      Effect.succeed({
        ...projection,
        runs: [failed, held],
        turnItems: [error],
        visibleTurnItems: [{ position: 0, visibility: "local" as const, item: error }],
        messages: [
          {
            id: held.userMessageId,
            runId: held.id,
            role: "user" as const,
            createdBy: "user" as const,
            text: "Held fixture message",
            attachments: [],
          },
        ],
      }),
    );

    expect(yield* engine.handle.organize({ session, act: { kind: "resumeQueue" } })).toMatchObject({
      ok: true,
    });
    expect(dispatch.mock.calls).toMatchObject([
      [{ type: "message.dispatch", manualContinuationOfRunId: failed.id }],
      [{ type: "queue.resume" }],
    ]);
    const attempts = logs.lines
      .flatMap(({ message }) => (Array.isArray(message) ? message : [message]))
      .filter((line) => typeof line === "string" && line.includes('"phase":"attempt"'));
    expect(attempts).toEqual([
      expect.stringMatching(/"delivery":"resume".*"billingScope":"whole-turn"/),
    ]);
  }).pipe(Effect.provide(logs.layer));
});

effectTest("a failed browser grant leaves the same draft revision retryable", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    let fail = true;
    const grant = vi.fn(() => {
      if (fail) throw new Error("fixture browser grant failed");
    });
    const { engine, dispatch } = yield* engineFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        allowBrowserMessage: grant,
        revokeBrowserMessage: vi.fn(),
      },
    );
    yield* firstCatalog(engine);
    dispatch.mockReturnValue(Effect.succeed({ sequence: 1 }));
    const send = () =>
      engine.handle
        .send({
          session,
          draftRevision: "retry-browser-grant",
          text: "fixture",
          delivery: { kind: "send" },
          attachments: [],
          context: {},
        })
        .pipe(Effect.provideService(LocalBrowserSend, {}));
    yield* Effect.exit(send());
    expect(dispatch).not.toHaveBeenCalled();
    fail = false;
    expect(yield* send()).toMatchObject({ ok: true });
    expect(grant).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(
      logs.lines
        .flatMap(({ message }) => (Array.isArray(message) ? message : [message]))
        .filter((line) => typeof line === "string" && line.includes('"phase":"attempt"')),
    ).toHaveLength(1);
  }).pipe(Effect.provide(logs.layer));
});

effectTest("a dispatch error keeps the revision unconfirmed and cannot dispatch it twice", () =>
  Effect.gen(function* () {
    const { engine, dispatch, get } = yield* engineFixture();
    yield* firstCatalog(engine);
    dispatch
      .mockReturnValueOnce(Effect.fail({ _tag: "OrchestrationV2DispatchCommandError" }))
      .mockReturnValue(Effect.succeed({ sequence: 1 }));
    const draft = {
      session,
      draftRevision: "typed-dispatch-error",
      delivery: { kind: "send" as const },
      text: "fixture",
      attachments: [],
      context: {},
    };
    expect(yield* engine.handle.send(draft)).toMatchObject({ ok: false });
    get.mockReturnValueOnce(Effect.fail(new Error("fixture retry projection failed")));
    expect(yield* engine.handle.send(draft)).toMatchObject({
      ok: false,
      refusal: "unavailable",
      detail: expect.stringContaining("could not confirm"),
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
  }),
);

effectTest("the delivery receipt cap counts resolved sends only", () =>
  Effect.gen(function* () {
    const directory = stateFixture(mkdtempSync(join(tmpdir(), "pe-receipts-")));
    const file = deliveryReceiptKind.in(directory, "fixture");
    const receipts = deliveryReceipts(directory, "fixture");
    const pending = { id: "pending", digest: "fixture-digest", accepted: false };
    const accepted = Array.from({ length: 256 }, (_, index) => ({
      ...pending,
      id: `resolved-${index}`,
      accepted: true,
    }));
    const last = { ...pending, id: "resolved-last", accepted: true };
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, JSON.stringify([pending, ...accepted]));
    yield* receipts.write(last.id, last);
    const saved = yield* receipts.read();
    expect(saved).toHaveLength(257);
    expect(saved).toContainEqual(pending);
    expect(saved.at(-1)).toEqual(last);
    expect(saved).not.toContainEqual(accepted[0]);
    const newer = { ...pending, id: "pending-later" };
    yield* receipts.write(newer.id, newer);
    expect((yield* receipts.read()).at(-1)).toEqual(newer);
  }),
);

effectTest("an unexpected target recheck failure leaves the revision unconfirmed", () =>
  Effect.gen(function* () {
    const { engine, dispatch, get, projection } = yield* engineFixture();
    yield* firstCatalog(engine);
    get
      .mockReturnValueOnce(Effect.succeed(projection))
      .mockReturnValueOnce(Effect.fail(new Error("fixture target recheck failed")));
    dispatch.mockReturnValue(Effect.succeed({ sequence: 1 }));
    const draft = {
      session,
      draftRevision: "target-read-failure",
      delivery: { kind: "send" as const },
      text: "fixture",
      attachments: [],
      context: {},
    };
    expect(yield* engine.handle.send(draft)).toMatchObject({ ok: false });
    expect(yield* engine.handle.send(draft)).toMatchObject({
      ok: false,
      refusal: "unavailable",
      detail: expect.stringContaining("could not confirm"),
    });
    expect(dispatch).not.toHaveBeenCalled();
  }),
);

for (const settle of ["timeout", "scope closed", "authorization error"] as const) {
  effectTest(`send audit records before dispatch and reports the reply evidence: ${settle}`, () => {
    const logs = captureLogs();
    const records = () =>
      logs.lines
        .flatMap(({ message }) => (Array.isArray(message) ? message : [message]))
        .filter(
          (line): line is string =>
            typeof line === "string" && line.startsWith('Pea {"event":"send",'),
        )
        .map((line) => JSON.parse(line.slice(4)));
    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { engine, dispatch } = yield* engineFixture();
          yield* firstCatalog(engine);
          const received = yield* Deferred.make<void>();
          dispatch.mockImplementation((command: { type: string }) =>
            Effect.gen(function* () {
              expect(command.type).toBe("message.dispatch");
              expect(records()).toEqual([
                expect.objectContaining({
                  phase: "attempt",
                  attemptId: expect.any(String),
                  dispatchAt: expect.any(Number),
                  requested: {
                    setupId: directCodex.instanceId,
                    model: original.model,
                    payer: "subscription",
                    engine: "codex",
                    routeKind: "direct",
                  },
                  savedSetup: { source: "unknown" },
                }),
              ]);
              yield* Deferred.succeed(received, undefined);
              if (settle === "authorization error")
                return yield* Effect.fail({
                  _tag: "EnvironmentAuthorizationError",
                  message: "Fixture refused",
                });
              // The fake commits the command but deliberately withholds its reply.
              return yield* Effect.never;
            }),
          );
          const caller = yield* engine.handle
            .send({
              session,
              draftRevision: "audit-probe",
              delivery: { kind: "send" },
              text: "Fixture send",
              attachments: [],
              context: {},
            })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(received);
          if (settle === "timeout") {
            yield* TestClock.adjust("12 seconds");
            expect(yield* Fiber.join(caller)).toMatchObject({
              ok: false,
              refusal: "unavailable",
            });
          }
          if (settle === "authorization error") yield* Fiber.join(caller);
        }),
      );
      const [attempt, outcome] = records();
      expect(records()).toHaveLength(2);
      expect(outcome).toMatchObject({
        phase: "outcome",
        attemptId: attempt.attemptId,
        outcome: "unknown",
      });
      expect(outcome.observedAt).toBeGreaterThanOrEqual(attempt.dispatchAt);
    }).pipe(Effect.provide(logs.layer));
  });
}

effectTest("payer records roll at the UTC month boundary and read only the requested month", () =>
  Effect.gen(function* () {
    const root = mkdtempSync(join(tmpdir(), "pe-payer-month-"));
    const machine = stateMachine(root);
    const diagnostics = makeEngineDiagnostics(undefined, payerRecordSink(machine));
    const write = (time: string, attemptId: string) =>
      diagnostics.send({
        phase: "outcome",
        attemptId,
        outcome: "accepted",
        observedAt: Date.parse(time),
      });
    const jan = randomUUID();
    const feb = randomUUID();
    expect(yield* write("2026-01-31T23:59:59.999Z", jan)).toBe(true);
    expect(yield* write("2026-02-01T00:00:00.000Z", feb)).toBe(true);
    expect(
      readdirSync(machine.state)
        .filter((name) => name.startsWith("payer-records"))
        .sort(),
    ).toEqual(["payer-records-2026-01.jsonl", "payer-records-2026-02.jsonl"]);
    expect([...readPayerRecords(machine, "2026-01")]).toMatchObject([{ attemptId: jan }]);
    expect([...readPayerRecords(machine, "2026-02")]).toMatchObject([{ attemptId: feb }]);
    expect([...readPayerRecords(machine, "2026-03")]).toEqual([]);
    expect(() => readPayerRecords(machine, "../2026-02")).toThrow();
    const first = payerRecordsKind.in(machine, "2026-01").path;
    const rows = Array.from({ length: 100 }, (_, index) =>
      JSON.stringify({ event: "send", phase: "outcome", index, detail: "été".repeat(160) }),
    );
    writeFileSync(first, readFileSync(first, "utf8") + "{torn\n" + rows.join("\n") + "\n");
    const [initial, ...scanned] = readPayerRecords(machine, "2026-01");
    expect(initial).toMatchObject({ attemptId: jan });
    expect(scanned).toEqual(rows.map((row) => JSON.parse(row)));
  }),
);

effectTest(
  "a read-only payer record leaves no pending receipt and a torn tail cannot swallow the retry",
  () =>
    Effect.gen(function* () {
      const { engine, launch, baseDir } = yield* engineFixture();
      yield* firstCatalog(engine);
      const machine = stateMachine(baseDir);
      const path = payerRecordsKind.in(machine, "1970-01").path;
      mkdirSync(machine.state, { recursive: true });
      writeFileSync(path, "{torn");
      chmodSync(path, 0o444);
      const receipts = join(baseDir, "delivery-receipts");
      const sink = payerRecordSink(machine);
      const lockedReceipts: string[] = [];
      let blockAudit = true;
      setSendAuditSink((line, at) => {
        if (blockAudit && existsSync(receipts)) {
          for (const name of readdirSync(receipts)) {
            const file = join(receipts, name);
            chmodSync(file, 0o444);
            lockedReceipts.push(file);
          }
        }
        sink(line, at);
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          chmodSync(path, 0o666);
          setSendAuditSink(undefined);
          for (const file of lockedReceipts) chmodSync(file, 0o666);
        }),
      );
      const draft = {
        model: choice(original, false),
        draftRevision: "audit-write-failure",
        delivery: { kind: "send" as const },
        text: "Fixture",
        attachments: [],
        context: {},
      };
      expect(yield* engine.handle.send(draft)).toMatchObject({
        ok: false,
        refusal: "unavailable",
        detail: expect.stringContaining("could not write the payer record"),
      });
      expect(launch).not.toHaveBeenCalled();
      expect(lockedReceipts).toEqual([]);
      expect(existsSync(receipts)).toBe(false);
      chmodSync(path, 0o666);
      blockAudit = false;
      const launchImpl = launch.getMockImplementation();
      launch.mockImplementationOnce((input) => {
        expect(JSON.parse(readFileSync(path, "utf8").split("\n")[1] ?? "")).toMatchObject({
          phase: "attempt",
        });
        return launchImpl?.(input);
      });
      expect(yield* engine.handle.send(draft)).toMatchObject({ ok: true });
      expect(launch).toHaveBeenCalledOnce();
    }),
);

effectTest(
  "a chat pinned to a missing firm setup keeps its readable transcript and asks for a setup",
  () =>
    Effect.gen(function* () {
      const firm = laneRoute(
        "codex",
        { gateway: "", credential: "firm-key" },
        inferenceDerivations(Buffer.alloc(32)).firmSetup(
          "codex",
          "/fixture",
          readCredential("fixture:gateway-engine.test:1", () => "fixture-firm-api-key"),
        ),
      );
      const { engine, dispatch } = yield* engineFixture(undefined, original, undefined, [
        firm,
        directClaude,
      ]);
      yield* firstCatalog(engine);
      engine.replaceLanes([directCodex, directClaude]);
      expect(yield* engine.readSession(session)).toMatchObject({
        title: "Saved thread",
        model: { lane: { kind: "retired", id: firm.instanceId, pays: "firm-key" } },
      });
      expect(
        yield* engine.handle.send({
          session,
          draftRevision: "choose-again",
          delivery: { kind: "send" },
          text: "Keep the draft",
          attachments: [],
          context: {},
        }),
      ).toMatchObject({
        ok: false,
        detail: "This chat's setup is no longer available. Choose a setup for a new chat.",
      });
      expect(dispatch).not.toHaveBeenCalled();
    }),
);

effectTest("publishes and sends the first gateway model and refuses a stale stored model", () =>
  Effect.gen(function* () {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => storeRows([replacement.model]));
    yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()));
    const read = yield* makeGatewayModelReader();
    const applied = { read: read(gateway) };
    const stale = yield* engineFixture(applied);
    expect((yield* firstCatalog(stale.engine)).default).toEqual(choice(replacement));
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
    expect((yield* firstCatalog(retiredDefault.engine)).default).toBeUndefined();
    expect(modelsOf(codex(first))).toEqual([
      { model: replacement.model, label: replacement.model },
    ]);
    const draft = {
      draftRevision: "first",
      delivery: { kind: "send" as const },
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
      expect.objectContaining({
        modelSelection: { ...replacement, instanceId: gatewayCodex.instanceId },
      }),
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
        delivery: { kind: "send" as const },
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
        instanceId: directCodex.instanceId,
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
            delivery: { kind: "send" as const },
            text: revision,
            context: {},
            attachments: [],
          });
          expect(outcome.ok).toBe(true);
        });

      const waitCredit = waitState(
        (state) => state.is === "needs" && state.why === "out-of-credit",
      );
      yield* send("refused", true);
      yield* waitCredit;
      const personal = laneRoute(
        "codex",
        { gateway: "", credential: "personal-key" },
        randomPersonalRevision(),
      );
      const nextRoute = yield* engineFixture(
        undefined,
        null,
        [{ ...provider, instanceId: personal.instanceId }],
        [personal, directClaude],
      );
      const replacementLane = codex(yield* firstCatalog(nextRoute.engine));
      expect(replacementLane.id).not.toBe(choice(original, false).lane);
      expect(replacementLane.state.is).toBe("ready");
      const saved = {
        providerInstances: { [directCodex.instanceId]: { driver: "codex", enabled: true } },
      };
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
      yield* waitState((state) => state.is === "needs" && state.why === "out-of-credit");
      yield* Queue.offer(updates, [{ ...provider, auth: { status: "unauthenticated" } }]);
      yield* waitState((state) => state.is === "needs" && state.why === "not-signed-in");
      yield* Queue.offer(updates, [provider]);
      yield* waitState((state) => state.is === "ready");

      yield* send("succeeded", false);
      yield* Queue.offer(updates, [{ ...provider, models: [] }]);
      // The confirmed model can still be sent after it disappears from the catalog.
      yield* waitState((state) => state.is === "checking" || state.is === "ready");
      yield* Queue.offer(updates, [{ ...provider, models: [], installed: false }]);
      yield* waitState((state) => state.is === "needs" && state.why === "not-installed");
      yield* Queue.offer(updates, [provider]);
      yield* waitState((state) => state.is === "ready");
    }),
);

effectTest("an active observer sees replacement gateway evidence without a T3 status frame", () =>
  Effect.gen(function* () {
    const reading = (id: string) => ({
      gateway,
      models: [{ id, endpoints: ["/v1/responses"], requiresClientAuth: false }],
    });
    const { engine } = yield* engineFixture(
      { read: Effect.succeed(reading(replacement.model)) },
      null,
    );
    expect((yield* firstCatalog(engine)).default).toEqual(choice(replacement));
    engine.replaceLanes([{ ...gatewayCodex, reading: reading(original.model) }, directClaude]);
    expect((yield* firstCatalog(engine)).default).toEqual(choice(original));
    engine.replaceLanes([gatewayCodex, directClaude]);
    expect(codex(yield* firstCatalog(engine)).state).toMatchObject({
      is: "needs",
      why: "gateway-unreachable",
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
      read: Effect.sync(read),
    });
    const draft = {
      text: "First prompt",
      draftRevision: "retry",
      delivery: { kind: "send" as const },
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
    const thread = hash("session", draft.draftRevision);
    reading = undefined;
    engine.replaceLanes([gatewayCodex, directClaude]);
    read.mockClear();
    expect(yield* engine.handle.send(draft)).toEqual({
      ok: true,
      value: { session: thread, run: { thread, turn: "accepted-run" } },
    });
    expect(read).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(yield* engine.handle.send({ ...draft, text: "Other prompt" })).toMatchObject({
      ok: false,
      refusal: "refused",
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
      const { engine, launch } = yield* engineFixture({ read }, saved);
      const catalog = yield* firstCatalog(engine);
      expect(modelsOf(codex(catalog))[0]?.model).toBe(original.model);
      expect(catalog.default).toEqual(choice(saved));
      expect(
        yield* engine.handle.send({
          text: "Hello",
          draftRevision: "saved",
          delivery: { kind: "send" as const },
          model: choice(saved),
          attachments: [],
          context: {},
        }),
      ).toMatchObject({ ok: true });
      expect(launch).toHaveBeenCalledWith(
        expect.objectContaining({
          modelSelection: { ...saved, instanceId: gatewayCodex.instanceId },
        }),
      );
    }),
);

effectTest("a missing program blocks launch and unmanaged engines never offer models", () =>
  Effect.gen(function* () {
    const model = { slug: original.model, name: original.model };
    const { engine, launch } = yield* engineFixture(undefined, null, [
      { instanceId: directCodex.instanceId, enabled: true, installed: false, models: [model] },
      { instanceId: "other-codex", enabled: true, installed: true, models: [model] },
      { instanceId: "other-claude", enabled: true, installed: true, models: [model] },
    ]);
    const reading = yield* firstCatalog(engine);
    expect(reading.lanes.map(({ engine }) => engine)).toEqual(["codex", "claude"]);
    const state = codex(reading).state;
    expect(state).toEqual({ is: "needs", why: "not-installed" });
    const draft = {
      delivery: { kind: "send" as const },
      draftRevision: "missing",
      text: "Hello",
      attachments: [],
      context: {},
    };
    expect(yield* engine.handle.send({ ...draft, model: choice(original, false) })).toEqual({
      ok: false,
      refusal: "refused",
      detail: "Install the engine in Settings before sending.",
    });
    expect(launch).not.toHaveBeenCalled();
  }),
);

effectTest("an existing chat explains why it cannot send during the first check", () =>
  Effect.gen(function* () {
    const { engine, dispatch } = yield* engineFixture(
      undefined,
      original,
      [
        {
          instanceId: directCodex.instanceId,
          enabled: true,
          installed: false,
          message: "Codex provider status has not been checked in this session yet.",
          models: [],
        },
      ],
      undefined,
      undefined,
      undefined,
      () => Effect.never,
    );
    const outcome = yield* engine.handle.send({
      session,
      draftRevision: "first-check",
      delivery: { kind: "send" as const },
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
    const reports = yield* Queue.unbounded<typeof Providers.Type>();
    const published = yield* Deferred.make<void>();
    const report = {
      instanceId: directCodex.instanceId,
      enabled: true,
      installed: false,
      models: [],
    };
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
      Stream.fromQueue(reports),
      refresh,
    );
    const catalog = yield* firstCatalog(engine);
    const settings = yield* makeAgentSettingsDoor(
      {
        getSettings: () =>
          Effect.succeed({ providerInstances: { [directCodex.instanceId]: { driver: "codex" } } }),
        updateSettings: () => Effect.die("Unexpected settings write"),
      },
      () => ({ ...engine.providers, list: () => Effect.succeed([]) }),
    );
    const states: string[] = [];
    const release = engine.observeLanes((reading) => {
      if (!("error" in reading)) {
        const state = codex(reading).state.is;
        states.push(state);
        if (state === "ready") Deferred.doneUnsafe(published, Effect.void);
      }
    });
    yield* Effect.addFinalizer(() => Effect.sync(release));
    const retry = yield* Effect.forkScoped(
      settings.act({ kind: "check-again", instanceId: codex(catalog).id }),
    );
    // Finish on either the refresh request or a completed act, so a no-op fails without a timeout.
    yield* Effect.raceFirst(Deferred.await(requested), Fiber.join(retry));
    expect(refresh).toHaveBeenCalledWith({
      instanceId: directCodex.instanceId,
      fresh: true,
      workspaceSnapshotsOnDemand: true,
    });
    expect(states).toEqual(["needs", "checking"]);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(retry);
    expect(states.at(-1)).toBe("needs");
    yield* Queue.offer(reports, [ready]);
    yield* Deferred.await(published);
    expect(states.at(-1)).toBe("ready");
  }),
);

effectTest("keyless Claude uses gateway model evidence ahead of its signed-out report", () =>
  Effect.gen(function* () {
    const model = "claude-fixture";
    const claude = fixtureGatewayLane("claude", gateway, "gateway-key");
    const lane = claude.lane.id;
    const selectedRoutes = [directCodex, claude];
    const { engine, get, launch, projection } = yield* engineFixture(
      {
        read: Effect.succeed({
          gateway,
          models: [{ id: model, endpoints: ["/v1/messages"], requiresClientAuth: false }],
        }),
      },
      null,
      [
        {
          instanceId: lane,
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
          modelSelection: { instanceId: lane, model },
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
      delivery: { kind: "send" as const },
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
      expect.objectContaining({ modelSelection: { instanceId: lane, model } }),
    );
  }),
);

effectTest("a refresh reply stays checking while a partial stream catches up", () =>
  Effect.gen(function* () {
    const installed = {
      instanceId: directCodex.instanceId,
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
      [directCodex],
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
      engine.providers.act(
        { kind: "refresh-provider", instanceId: directCodex.instanceId },
        "codex",
      ),
    );
    yield* Deferred.await(started);
    expect((yield* Queue.take(observed)).is).toBe("checking");
    yield* Queue.offer(reports, []);
    expect((yield* Queue.take(observed)).is).toBe("checking");
    yield* Deferred.succeed(finish, undefined);
    yield* Queue.offer(reports, [
      {
        ...installed,
        message: "Codex provider status has not been checked in this session yet.",
      },
    ]);
    expect((yield* Queue.take(observed)).is).toBe("checking");
    yield* Queue.offer(reports, [installed]);
    yield* Fiber.join(refresh);
    expect(codex(yield* firstCatalog(engine)).state.is).toBe("ready");
  }),
);

effectTest("the shared installation ignores a same-stamp replay and accepts a clock rollback", () =>
  Effect.gen(function* () {
    const firm = laneRoute(
      "codex",
      { gateway: "", credential: "firm-key" },
      inferenceDerivations(Buffer.alloc(32)).firmSetup(
        "codex",
        "C:/fake",
        readCredential("fixture:gateway-key-replay", () => "fixture-key"),
      ),
    );
    const routes = [directCodex, firm];
    const ready = routes.map(({ instanceId }, index) => ({
      instanceId,
      enabled: true,
      installed: true,
      version: index === 0 ? "1.5.0" : "2.0.0",
      checkedAt: index === 0 ? "2026-12-01T12:04:00Z" : "2026-12-01T12:05:00Z",
      models: [{ slug: original.model, name: "Codex" }],
    }));
    const removed = { ...ready[1]!, installed: false, version: undefined };
    const reports = yield* Queue.unbounded<typeof Providers.Type>();
    const { engine } = yield* engineFixture(
      undefined,
      original,
      [ready[0]!, removed],
      routes,
      undefined,
      Stream.fromQueue(reports),
    );
    expect((yield* firstCatalog(engine)).lanes.map(({ state }) => state.is)).toEqual([
      "ready",
      "ready",
    ]);
    const publish = (
      rows: typeof Providers.Type,
      match: (catalog: Lanes) => boolean = () => true,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const published = yield* Deferred.make<void>();
          let emissions = 0;
          const off = engine.observeLanes((reading) => {
            if ("lanes" in reading && ++emissions >= 2 && match(reading))
              Deferred.doneUnsafe(published, Effect.void);
          });
          yield* Effect.addFinalizer(() => Effect.sync(off));
          yield* Queue.offer(reports, rows);
          yield* Deferred.await(published);
        }),
      );
    yield* publish(ready);
    yield* publish([ready[0]!, removed]);
    expect(engine.providers.engineInstallation("codex")).toEqual({
      state: "installed",
      version: "2.0.0",
    });
    expect((yield* firstCatalog(engine)).lanes.map(({ state }) => state.is)).toEqual([
      "ready",
      "ready",
    ]);
    engine.replaceLanes([directCodex]);
    expect(engine.providers.engineInstallation("codex")).toEqual({
      state: "installed",
      version: "2.0.0",
    });
    expect(codex(yield* firstCatalog(engine)).state.is).toBe("ready");
    yield* publish(
      [
        {
          ...ready[0]!,
          installed: false,
          version: undefined,
          checkedAt: "2026-12-01T12:03:00Z",
        },
      ],
      (reading) => codex(reading).state.is === "needs",
    );
    expect(engine.providers.engineInstallation("codex")).toEqual({ state: "missing" });
    expect(codex(yield* firstCatalog(engine)).state).toEqual({ is: "needs", why: "not-installed" });
  }),
);

effectTest("a newly applied lane the engine never lists offers Check again", () =>
  Effect.gen(function* () {
    const refresh = vi.fn(() => Effect.succeed({ providers: [] }));
    const { engine } = yield* engineFixture(undefined, null, [], [], undefined, undefined, refresh);
    const states: Lane["state"][] = [];
    const stop = engine.observeLanes((reading) => {
      if (!("error" in reading) && reading.lanes.length) states.push(codex(reading).state);
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    engine.replaceLanes([directCodex], [directCodex.instanceId]);
    expect(states.at(-1)).toEqual({ is: "checking" });
    const check = yield* engine.providers
      .act({ kind: "refresh-provider", instanceId: directCodex.instanceId }, "codex")
      .pipe(Effect.forkScoped);
    yield* TestClock.adjust("30 seconds");
    expect(Exit.isFailure(yield* Fiber.await(check))).toBe(true);
    expect(refresh).toHaveBeenCalledExactlyOnceWith({
      instanceId: directCodex.instanceId,
      fresh: true,
      workspaceSnapshotsOnDemand: true,
    });
    expect(states.at(-1)).toEqual({
      is: "needs",
      why: "could-not-check",
    });
  }),
);

effectTest("a fresh reply that omits a previously listed lane offers Check again", () =>
  Effect.gen(function* () {
    const { engine } = yield* engineFixture(
      undefined,
      original,
      undefined,
      undefined,
      undefined,
      undefined,
      () => Effect.succeed({ providers: [] }),
    );
    expect(codex(yield* firstCatalog(engine)).state.is).toBe("ready");
    const check = yield* engine.providers
      .act({ kind: "refresh-provider", instanceId: directCodex.instanceId }, "codex")
      .pipe(Effect.forkScoped);
    yield* TestClock.adjust("30 seconds");
    expect(Exit.isFailure(yield* Fiber.await(check))).toBe(true);
    expect(codex(yield* firstCatalog(engine)).state).toEqual({
      is: "needs",
      why: "could-not-check",
    });
  }),
);

effectTest("a disappearing report starts one bounded probe and offers Check again", () =>
  Effect.gen(function* () {
    const reports = yield* Queue.unbounded<typeof Providers.Type>();
    const requested = yield* Deferred.make<void>();
    const refresh = vi.fn(() =>
      Deferred.succeed(requested, undefined).pipe(Effect.andThen(Effect.never)),
    );
    const { engine } = yield* engineFixture(
      undefined,
      original,
      undefined,
      [directCodex],
      undefined,
      Stream.fromQueue(reports),
      refresh,
    );
    expect(codex(yield* firstCatalog(engine)).state.is).toBe("ready");
    yield* Queue.offer(reports, []);
    yield* Deferred.await(requested);
    const states: Lane["state"][] = [];
    const stop = engine.observeLanes((reading) => {
      if ("lanes" in reading) states.push(codex(reading).state);
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    expect(states.at(-1)).toEqual({ is: "checking" });
    yield* TestClock.adjust("31 seconds");
    expect(states.at(-1)).toEqual({ is: "needs", why: "could-not-check" });
    expect(refresh).toHaveBeenCalledTimes(1);
  }),
);

effectTest("a send still creating its project is refused when its lane is disabled meanwhile", () =>
  Effect.gen(function* () {
    const report = {
      instanceId: directCodex.instanceId,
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
        delivery: { kind: "send" as const },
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

effectTest("a retired saved default is absent and a draft cannot send without choosing", () =>
  Effect.gen(function* () {
    const alternateGateway = fixtureGatewayLane("codex", "https://alternate.test", "gateway-key");
    const report = {
      instanceId: directCodex.instanceId,
      enabled: true,
      installed: true,
      models: [{ slug: original.model, name: "Fixture" }],
    };
    const { engine, launch } = yield* engineFixture(
      {
        read: Effect.succeed({
          gateway: "https://alternate.test",
          models: [
            {
              id: original.model,
              endpoints: ["/v1/responses"],
              requiresClientAuth: false,
            },
          ],
        }),
      },
      original,
      [report, { ...report, instanceId: alternateGateway.instanceId }],
      [directCodex, alternateGateway, gatewayCodex],
      { lane: gatewayCodex.lane.id, model: original.model },
    );
    const offered = engine.providers
      .lanes()
      .find(({ instanceId }) => instanceId === alternateGateway.instanceId)!;
    engine.replaceLanes([directCodex, offered]);
    expect((yield* firstCatalog(engine)).default).toBeUndefined();
    expect(
      (yield* engine.handle.send({
        model: { lane: gatewayCodex.instanceId, model: original.model },
        draftRevision: "retired-default",
        delivery: { kind: "send" },
        text: "Fixture",
        attachments: [],
        context: {},
      })).ok,
    ).toBe(false);
    expect(launch).not.toHaveBeenCalled();
    const direct = choice(original, false);
    expect(yield* engine.handle.setModel(direct)).toMatchObject({ ok: true });
    expect((yield* firstCatalog(engine)).default).toEqual(direct);
  }),
);

effectTest("a provider diagnostic logs the error with its credential redacted", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const canary = "Az9Qb8Rc7Sd6Te5Uf4Vg3Wh2Xi1Yj0ZkLMN4";
    const report = {
      instanceId: directCodex.instanceId,
      enabled: true,
      installed: true,
      models: [],
      message: "Provider returned 403 for " + canary,
    };
    const { engine } = yield* engineFixture(undefined, original, [report]);
    const reading = yield* firstCatalog(engine);
    expect(JSON.stringify(reading).includes(canary)).toBe(false);
    const output = JSON.stringify(logs.lines);
    expect(output).toContain("Provider returned 403 for [redacted]");
    expect(output.includes(canary)).toBe(false);
  }).pipe(Effect.provide(logs.layer));
});

effectTest("retiring an engine choice interrupts its pending refresh", () =>
  Effect.gen(function* () {
    const report = {
      instanceId: directCodex.instanceId,
      enabled: true,
      installed: true,
      models: [{ slug: original.model, name: "Fixture" }],
    };
    const requested = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const refresh = () =>
      Deferred.succeed(requested, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
        Effect.as({ providers: [] }),
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
      );
    const { engine } = yield* engineFixture(
      undefined,
      original,
      [report],
      [directCodex],
      undefined,
      undefined,
      refresh,
    );
    expect(codex(yield* firstCatalog(engine)).state.is).toBe("ready");
    const oldRefresh = yield* Effect.forkScoped(
      engine.providers.act(
        { kind: "refresh-provider", instanceId: directCodex.instanceId },
        "codex",
      ),
    );
    yield* Deferred.await(requested);
    engine.replaceLanes([]);
    engine.replaceLanes([directCodex]);
    expect(codex(yield* firstCatalog(engine)).state.is).toBe("ready");
    yield* Deferred.await(interrupted);
    yield* Fiber.join(oldRefresh);
    expect(codex(yield* firstCatalog(engine)).state.is).toBe("ready");
  }),
);
effectTest("unreported direct status does not strand a gateway lane in checking", () =>
  Effect.gen(function* () {
    const gatewaySubscription = fixtureGatewayLane("codex", gateway, "subscription");
    const direct = yield* Deferred.make<Lanes>();
    const report = {
      instanceId: gatewaySubscription.instanceId,
      enabled: true,
      installed: true,
      models: [{ slug: original.model, name: "Fixture" }],
    };
    const { engine } = yield* engineFixture(
      {
        read: Effect.succeed({
          gateway,
          models: [
            {
              id: original.model,
              endpoints: ["/v1/responses"],
              requiresClientAuth: true,
            },
          ],
        }),
      },
      original,
      [report],
      [gatewaySubscription, directCodex],
      undefined,
      undefined,
      () => Effect.succeed({ providers: [report] }),
    );
    const check = yield* engine.providers
      .act({ kind: "refresh-provider", instanceId: directCodex.instanceId }, "codex")
      .pipe(Effect.forkScoped);
    yield* TestClock.adjust("30 seconds");
    expect(Exit.isFailure(yield* Fiber.await(check))).toBe(true);
    const release = engine.observeLanes((reading) => {
      if (
        !("error" in reading) &&
        reading.lanes.some((lane) => lane.id === directCodex.lane.id && lane.state.is === "needs")
      )
        Deferred.doneUnsafe(direct, Effect.succeed(reading));
    });
    yield* Effect.addFinalizer(() => Effect.sync(release));
    const reading = yield* Deferred.await(direct);
    expect(reading.lanes.find((lane) => lane.id === gatewaySubscription.lane.id)?.state.is).toBe(
      "needs",
    );
  }),
);

effectTest("a saved model drops stale options and can send", () =>
  Effect.gen(function* () {
    const saved = { ...original, options: [{ id: "reasoningEffort", value: "high" }] };
    const { engine, launch } = yield* engineFixture(undefined, saved, [
      {
        instanceId: directCodex.instanceId,
        enabled: true,
        installed: true,
        models: [{ slug: original.model, name: "Fixture" }],
      },
      {
        instanceId: directClaude.instanceId,
        enabled: true,
        installed: true,
        models: [{ slug: "fixture-claude", name: "Fixture Claude" }],
      },
    ]);
    const catalog = yield* firstCatalog(engine);
    expect(catalog.default).toEqual(choice(original, false));
    expect(catalog.lanes.filter(({ state }) => state.is === "ready")).toHaveLength(2);
    if (!catalog.default) throw Error("The fixture did not publish a default");
    const result = yield* engine.handle.send({
      model: catalog.default,
      text: "fixture",
      draftRevision: "review2-stale-default",
      delivery: { kind: "send" as const },
      attachments: [],
      context: {},
    });
    expect(result).toMatchObject({ ok: true });
    expect(launch).toHaveBeenCalledOnce();
  }),
);

effectTest("provider diagnostics cannot enter the reading, transcript or refusal", () =>
  Effect.gen(function* () {
    const plain = ["fixture canary", "+", '"with quotes"'].join("");
    const encoded = encodeURIComponent(plain);
    const foreign = ["unknown", "fixture", "credential"].join("-");
    const raw = `API Error: 401 ${plain} https://test.invalid/${encoded} ${JSON.stringify({ api_key: foreign })}`;
    const report = {
      instanceId: directCodex.instanceId,
      enabled: true,
      installed: true,
      availability: "unavailable" as const,
      models: [],
      message: raw,
    };
    const { engine, get, projection } = yield* engineFixture(undefined, original, [report]);
    const failure = { code: "api_error_401", message: raw };
    const item = {
      id: "failure",
      ordinal: 1,
      threadId: session,
      runId: "failed-run",
      type: "error",
      status: "failed" as const,
      title: null,
      nativeItemRef: null,
      failure,
    };
    const assistant = { ...item, id: "diagnostic", type: "assistant_message", text: raw };
    get.mockReturnValue(
      Effect.succeed({
        ...projection,
        turnItems: [assistant, item],
        visibleTurnItems: [assistant, item].map((item, position) => ({
          position,
          visibility: "local",
          item,
        })),
      }),
    );
    const reading = yield* firstCatalog(engine);
    expect(codex(reading).state).toEqual({ is: "needs", why: "unavailable" });
    const chat = yield* engine.readSession(session);
    expect(chat.items.map(({ kind }) => kind)).toEqual(["notice", "notice"]);
    const refused = yield* engine.handle.send({
      session,
      draftRevision: "blocked",
      delivery: { kind: "send" as const },
      text: "Hello",
      attachments: [],
      context: {},
    });
    expect(refused).toMatchObject({ ok: false, refusal: "refused" });
    const published = JSON.stringify({ reading, chat, refused });
    expect(
      [plain, JSON.stringify(plain).slice(1, -1), encoded, foreign].some((value) =>
        published.includes(value),
      ),
    ).toBe(false);
  }),
);

effectTest("a tool call carries the engine's own call id, and none when T3 has none", () =>
  Effect.gen(function* () {
    const { engine, get, projection } = yield* engineFixture(undefined, original);
    const call = (id: string, nativeId: string | null) => ({
      id,
      ordinal: 1,
      threadId: session,
      runId: "run-1",
      type: "mcp_tool_call",
      status: "completed" as const,
      title: "pe_do",
      toolName: "pe_do",
      nativeItemRef: { driver: "codex", nativeId },
    });
    const items = [call("named", "call_publish"), call("unnamed", null)];
    get.mockReturnValue(
      Effect.succeed({
        ...projection,
        turnItems: items,
        visibleTurnItems: items.map((item, position) => ({ position, visibility: "local", item })),
      }),
    );
    const chat = yield* engine.readSession(session);
    expect(chat.items.map((item) => item.kind === "tool" && item.engineCallId)).toEqual([
      "call_publish",
      undefined,
    ]);
  }),
);

effectTest("a refresh reply cannot replace a provider row from the config stream", () =>
  Effect.gen(function* () {
    const installed = {
      instanceId: directCodex.instanceId,
      enabled: true,
      installed: true,
      models: [{ slug: original.model, name: "Fixture" }],
    };
    const { engine } = yield* engineFixture(
      undefined,
      original,
      [installed],
      [directCodex],
      undefined,
      undefined,
      () => Effect.succeed({ providers: [{ ...installed, installed: false }] }),
    );
    expect(codex(yield* firstCatalog(engine)).state.is).toBe("ready");
    yield* engine.providers.act(
      { kind: "refresh-provider", instanceId: directCodex.instanceId },
      "codex",
    );
    expect(codex(yield* firstCatalog(engine)).state.is).toBe("ready");
  }),
);

effectTest("a started chat drops options its model stopped offering before it sends", () =>
  Effect.gen(function* () {
    const { engine, get, dispatch, projection } = yield* engineFixture();
    get.mockReturnValue(
      Effect.succeed({
        ...projection,
        thread: {
          ...projection.thread,
          modelSelection: { ...original, options: [{ id: "retired-setting", value: "removed" }] },
        },
      }),
    );
    dispatch.mockReturnValue(Effect.void);
    yield* firstCatalog(engine);
    const sent = yield* engine.handle.send({
      session,
      draftRevision: "stale-option",
      delivery: { kind: "send" as const },
      text: "fixture",
      attachments: [],
      context: {},
    });
    expect(sent).toMatchObject({ ok: true });
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
      "thread.model-selection.set",
      "message.dispatch",
    ]);
    expect(dispatch.mock.calls[0]?.[0].modelSelection).toEqual(original);
  }),
);
