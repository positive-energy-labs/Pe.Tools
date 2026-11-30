import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Clock, DateTime, Deferred, Effect, Fiber, Layer, Schedule, Schema, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect, vi } from "vite-plus/test";
import { z } from "zod";
import { bindWork, documentKeySchema, threadExportSchema } from "@pe/agent-contracts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { T3_CONTEXT_SECRET_VARIABLE } from "@pe/runtime/context";
import { fixtureModel, fixtureProvider } from "./fixtures/t3-engine/provider.ts";
import { detachedBridge, effectTest, sessionView } from "./effect-test.ts";
import { bootHost } from "./real-server.ts";
import {
  AgentModels,
  CancelOutcome,
  ComposerCommands,
  OrganizeInput,
  OrganizeOutcome,
  StageAssetOutcome,
  SendOutcome,
  SessionRef,
  SessionRow,
  SetModelOutcome,
  type SessionView,
  type RosterAct,
  type RunRef,
} from "@pe/agent-contracts/pea-session";
import { makeAgentSettingsDoor } from "../src/engine/agent-settings.ts";
import { ReadOwner } from "../src/builtin-inputs.ts";
import { makeCallRoute } from "../src/call-route.ts";
import { admitPage, callerOf, exchangeT3Context } from "../src/control.ts";
import { attachRunBinding, type RunBindingEvent } from "../src/engine/run-binding.ts";
import { RunRegistry } from "../src/run-registry.ts";
import {
  openEngineOnSidecar,
  type EngineOptions,
  type SessionEngine,
} from "../src/engine/engine.ts";
import * as Engine from "../src/engine/engine.ts";
import { observeEngine, sessionDoor } from "../src/engine/host.ts";
import { connectT3 } from "../src/engine/rpc.ts";
import * as Rpc from "../src/engine/rpc.ts";
import { startSidecar } from "../src/engine/sidecar.ts";
import { projectShellTimeline } from "../src/reads/shell-timeline.ts";
import { sessionRows, ThreadView } from "../src/engine/view.ts";
import { ShellFrame, ThreadFrame } from "../src/engine/wire.ts";

effectTest("the model catalog omits ultracode and keeps other traits", () =>
  Effect.sync(() => {
    const frame = {
      instanceId: "fixture",
      displayName: "Fixture",
      enabled: true,
      models: [
        {
          slug: "fixture-model",
          name: "Fixture model",
          capabilities: {
            optionDescriptors: [
              { id: "UltraCode", label: "Ultracode", type: "boolean", currentValue: true },
              { id: "fast", label: "Fast", type: "boolean", currentValue: true },
            ],
          },
        },
      ],
    } as const;
    expect(Engine.catalogModels([frame])).toEqual([
      {
        instanceId: "fixture",
        provider: "Fixture",
        model: "fixture-model",
        label: "Fixture model",
        enabled: true,
        traits: [{ id: "fast", label: "Fast", kind: "boolean", defaultValue: true }],
      },
    ]);
    expect(Engine.catalogModels([frame], true)[0]?.traits?.[0]).toMatchObject({
      id: "UltraCode",
      defaultValue: true,
    });
  }),
);

effectTest("the catalog publishes managed Claude and keeps unrelated drivers", () =>
  Effect.sync(() => {
    const models = [{ slug: "test-model", name: "Test model" }];
    expect(
      Engine.catalogModels([
        { instanceId: "claudeAgent", enabled: true, models },
        { instanceId: "pea-claude", displayName: "Pea Claude", enabled: true, models },
        { instanceId: "codex", enabled: true, models },
        { instanceId: "gemini", displayName: "Gemini", enabled: true, models },
      ]).map(({ instanceId, provider }) => [instanceId, provider]),
    ).toEqual([
      ["pea-claude", "Claude"],
      ["codex", "Codex"],
      ["gemini", "Gemini"],
    ]);
  }),
);

// The published binary emitted these frames. The fixture model name is normalized.
const chunk = Schema.Struct({
  _tag: Schema.Literal("Chunk"),
  values: Schema.Array(Schema.Unknown),
});

effectTest("a snoozed shelf wakes on new requests, child approvals and fresh failures", () =>
  Effect.gen(function* () {
    const frames = yield* Effect.tryPromise(() =>
      readFile(new URL("./fixtures/t3-engine/v0.1.13.ndjson", import.meta.url), "utf8"),
    );
    const roster = frames
      .trim()
      .split("\n")
      .flatMap((line) => Schema.decodeUnknownSync(chunk)(JSON.parse(line)).values)
      .flatMap((raw) => {
        const frame = Schema.decodeUnknownOption(ShellFrame)(raw);
        return frame._tag === "Some" && frame.value.kind === "snapshot"
          ? frame.value.snapshot.threads
          : [];
      });
    const base = roster[0];
    if (!base) return yield* Effect.die("Missing T3 shell thread");
    const snoozedAt = DateTime.makeUnsafe(10_000);
    const snoozedUntil = DateTime.makeUnsafe(20_000);
    const waiting = { ...base, status: "waiting" as const, snoozedAt, snoozedUntil };
    const oldQuestion = { id: "question", kind: "user_input", createdAt: snoozedAt };
    const fresh = DateTime.makeUnsafe(11_000);
    const child = {
      ...waiting,
      id: SessionRef.make("child"),
      creationSource: "mcp",
      activityRunStatus: "waiting" as const,
      lineage: {
        ...waiting.lineage,
        parentThreadId: waiting.id,
        relationshipToParent: "subagent" as const,
      },
      pendingRuntimeRequest: { id: "approval", kind: "approval", createdAt: fresh },
    };
    const project = (thread: typeof base, related: readonly (typeof base)[] = []) =>
      sessionRows(new Map([thread, ...related].map((row) => [row.id, row])), 12_000)[0]?.shelf;
    expect(project({ ...waiting, pendingRuntimeRequest: oldQuestion })).toBe("snoozed");
    expect(
      project({ ...waiting, pendingRuntimeRequest: { ...oldQuestion, createdAt: fresh } }),
    ).toBe("active");
    expect(project(waiting, [child])).toBe("active");
    expect(
      project({
        ...waiting,
        status: "failed",
        activityRunStatus: null,
        latestRunCompletedAt: fresh,
      }),
    ).toBe("active");
  }),
);

effectTest("a stale Stop and a send on retired Claude both preserve the thread", () =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise(() =>
      readFile(new URL("./fixtures/t3-engine/v0.1.13.ndjson", import.meta.url), "utf8"),
    );
    const [shell, ...frames] = text
      .trim()
      .split("\n")
      .map((line) => Schema.decodeUnknownSync(chunk)(JSON.parse(line)));
    const roster = Schema.decodeUnknownSync(ShellFrame)(shell!.values[0]);
    const snapshot = frames
      .flatMap((frame) => frame.values)
      .map((frame) => Schema.decodeUnknownSync(ThreadFrame)(frame))
      .find((frame) => frame.kind === "snapshot");
    if (roster.kind !== "snapshot" || !snapshot) return yield* Effect.die("Missing T3 snapshot");
    const { projection } = snapshot;
    const source = projection.runs[0];
    if (!source) return yield* Effect.die("Missing T3 run");
    const run = { ...source, status: "running" as const };
    const session = projection.thread.id;
    const child = SessionRef.make("child-session");
    const delegated = {
      id: "child-task",
      runId: run.id,
      childThreadId: child,
      title: null,
      origin: "provider_native" as const,
      status: "running" as const,
    };
    const before = { ...projection, runs: [run], subagents: [delegated] };
    const childRun = { ...run, id: "child-run" };
    const childView = {
      ...projection,
      thread: { ...projection.thread, id: child },
      runs: [childRun],
      subagents: [],
    };
    const get = vi
      .fn()
      .mockReturnValueOnce(Effect.succeed(before))
      .mockReturnValueOnce(Effect.succeed(childView))
      .mockReturnValueOnce(Effect.succeed(before))
      .mockReturnValueOnce(Effect.succeed({ ...projection, runs: [], subagents: [] }));
    const dispatch = vi.fn(() => Effect.succeed({ sequence: 1 }));
    const fence = vi.fn(() => Effect.void);
    const unused = () => Effect.die("Unexpected T3 RPC");
    const unusedStream = () => {
      throw new Error("Unexpected T3 stream");
    };
    const fake: Effect.Success<ReturnType<typeof connectT3>> = {
      "orchestration.subscribeShell": () =>
        Stream.make({
          ...roster,
          snapshot: { ...roster.snapshot, threads: [], archivedThreads: [] },
        }).pipe(Stream.concat(Stream.never)),
      "orchestration.subscribeThread": () => Stream.never,
      "orchestration.getArchivedShellSnapshot": () =>
        Effect.succeed({ snapshotSequence: roster.snapshot.snapshotSequence, threads: [] }),
      "orchestration.getThreadProjection": get,
      "orchestration.dispatchCommand": dispatch,
      "orchestration.launchThread": unused,
      "projects.mutate": unused,
      "attachments.createUploadUrl": unused,
      "attachments.delete": unused,
      "server.getSettings": unused,
      "server.refreshProviders": unused,
      subscribeServerConfig: () => Stream.never,
      "server.updateSettings": unused,
      "server.getConfig": unused,
      "server.updateProvider": unused,
      "provider.install.subscribe": unusedStream,
      "provider.install.start": unused,
      "provider.install.remove": unused,
      "provider.install.cancel": unused,
      "provider.auth.subscribe": unusedStream,
      "provider.auth.start": unused,
      "provider.auth.cancel": unused,
      "provider.auth.logout": unused,
      "provider.auth.complete": unused,
      "provider.auth.respond": unused,
      settings: { getSettings: unused, updateSettings: unused },
    };
    const stub = vi.spyOn(Rpc, "connectT3").mockReturnValueOnce(Effect.succeed(fake));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        stub.mockRestore();
      }),
    );
    const engine = yield* openEngineOnSidecar(
      {
        baseDir: "",
        workspaceRoot: "",
        bindRuns: () => Effect.succeed({ closePeRunAuthority: fence }),
      },
      { origin: "http://127.0.0.1", bearer: "fixture", pid: undefined },
    );
    expect(
      yield* engine.handle.cancel({ session, run: { thread: session, turn: run.id } }),
    ).toMatchObject({ ok: false, refusal: "stale" });
    expect(get).toHaveBeenCalledTimes(4);
    expect(fence).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();

    const idle = { ...before, runs: [{ ...run, status: "completed" as const }] };
    get
      .mockReturnValueOnce(Effect.succeed(idle))
      .mockReturnValueOnce(Effect.succeed(childView))
      .mockReturnValueOnce(Effect.succeed(idle))
      .mockReturnValueOnce(Effect.succeed(idle));
    const stopped = [
      { thread: session, turn: run.id },
      { thread: child, turn: childRun.id },
    ];
    expect(yield* engine.handle.cancel({ session })).toEqual({ ok: true, value: { stopped } });
    expect(fence.mock.calls).toEqual(stopped.map((ref) => [ref]));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threadId: session, runId: run.id, type: "run.interrupt" }),
    );

    dispatch.mockClear();
    get.mockReturnValueOnce(
      Effect.succeed({
        ...idle,
        thread: {
          ...idle.thread,
          modelSelection: { instanceId: "claudeAgent", model: "sonnet" },
        },
      }),
    );
    expect(
      yield* engine.handle.send({
        session,
        draftRevision: "after-claude-retirement",
        text: "Continue here",
        attachments: [],
        mode: "auto",
        context: {},
      }),
    ).toEqual({
      ok: false,
      refusal: "refused",
      detail:
        "This session uses the retired Claude instance. Choose Claude in the model picker to continue.",
    });
    expect(dispatch).not.toHaveBeenCalled();
  }),
);

effectTest("the host refuses a pending question once with zero or two transcript viewers", () =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise(() =>
      readFile(new URL("./fixtures/t3-engine/v0.1.13.ndjson", import.meta.url), "utf8"),
    );
    const [shell, ...frames] = text
      .trim()
      .split("\n")
      .map((line) => Schema.decodeUnknownSync(chunk)(JSON.parse(line)));
    const roster = Schema.decodeUnknownSync(ShellFrame)(shell!.values[0]);
    const snapshot = frames
      .flatMap((frame) => frame.values)
      .map((frame) => Schema.decodeUnknownSync(ThreadFrame)(frame))
      .find((frame) => frame.kind === "snapshot");
    const thread = roster.kind === "snapshot" ? roster.snapshot.threads[0] : undefined;
    if (roster.kind !== "snapshot" || !snapshot || !thread)
      return yield* Effect.die("Missing T3 fixture");
    const first = { id: "no-viewers", kind: "user_input", createdAt: DateTime.makeUnsafe(0) };
    const second = { ...first, id: "two-viewers" };
    const dispatch = vi.fn((_command: unknown) => Effect.succeed({ sequence: 1 }));
    const deliver = yield* Deferred.make<void>();
    const delivered = yield* Deferred.make<void>();
    const bothViewed = yield* Deferred.make<void>();
    const later = {
      kind: "thread.updated",
      sequence: roster.snapshot.snapshotSequence + 1,
      thread: { ...thread, pendingRuntimeRequest: second },
    } as const;
    type T3 = Effect.Success<ReturnType<typeof connectT3>>;
    const rpc: Pick<
      T3,
      | "orchestration.subscribeShell"
      | "orchestration.getArchivedShellSnapshot"
      | "orchestration.subscribeThread"
      | "orchestration.dispatchCommand"
    > = {
      "orchestration.subscribeShell": ({ afterSequence }: { afterSequence?: number }) =>
        afterSequence === undefined
          ? Stream.make({
              ...roster,
              snapshot: {
                ...roster.snapshot,
                threads: [{ ...thread, pendingRuntimeRequest: first }],
              },
            })
          : Stream.unwrap(
              Deferred.await(deliver).pipe(
                Effect.as(
                  Stream.make(later, { ...later, sequence: later.sequence + 1 }).pipe(
                    Stream.concat(
                      Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
                    ),
                    Stream.concat(Stream.never),
                  ),
                ),
              ),
            ),
      "orchestration.getArchivedShellSnapshot": () =>
        Effect.succeed({ snapshotSequence: 0, threads: [] }),
      "orchestration.subscribeThread": () =>
        Stream.make({
          ...snapshot,
          projection: {
            ...snapshot.projection,
            runtimeRequests: [{ id: second.id, kind: second.kind, status: "pending" as const }],
          },
        }).pipe(Stream.concat(Stream.never)),
      "orchestration.dispatchCommand": dispatch,
    };
    const stub = vi.spyOn(Rpc, "connectT3").mockReturnValueOnce(Effect.succeed(rpc as T3));
    yield* Effect.addFinalizer(() => Effect.sync(() => void stub.mockRestore()));
    const engine = yield* openEngineOnSidecar(
      { baseDir: "", workspaceRoot: "" },
      { origin: "http://127.0.0.1", bearer: "fixture", pid: undefined },
    );
    const refusalFor = (requestId: string) =>
      expect.objectContaining({ type: "runtime-request.respond", requestId, decision: "cancel" });
    expect(dispatch.mock.calls).toEqual([[refusalFor(first.id)]]);

    let snapshots = 0;
    const receive: Parameters<SessionEngine["observeSession"]>[1] = (update) => {
      if ("snapshot" in update && ++snapshots === 2) Deferred.doneUnsafe(bothViewed, Effect.void);
    };
    const release = [
      engine.observeSession(thread.id, receive),
      engine.observeSession(thread.id, receive),
    ];
    yield* Effect.addFinalizer(() => Effect.sync(() => release.forEach((stop) => stop())));
    yield* Deferred.await(bothViewed);
    yield* Deferred.succeed(deliver, undefined);
    yield* Deferred.await(delivered);
    expect(dispatch.mock.calls).toEqual([[refusalFor(first.id)], [refusalFor(second.id)]]);
  }),
);

effectTest("v0.1.13 shell, thread and turn frames decode and reduce to Pe session state", () =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise(() =>
      readFile(new URL("./fixtures/t3-engine/v0.1.13.ndjson", import.meta.url), "utf8"),
    );
    const [shell, ...frames] = text
      .trim()
      .split("\n")
      .map((line) => Schema.decodeUnknownSync(chunk)(JSON.parse(line)));
    expect(shell).toBeDefined();
    expect(
      shell!.values.map((value) => Schema.decodeUnknownSync(ShellFrame)(value)),
    ).toContainEqual(expect.objectContaining({ kind: "snapshot" }));
    const shellFrames = [shell!, ...frames]
      .flatMap((frame) => frame.values)
      .flatMap((value) => {
        const decoded = Schema.decodeUnknownOption(ShellFrame)(value);
        return decoded._tag === "Some" ? [decoded.value] : [];
      });
    expect(shellFrames).toContainEqual(
      expect.objectContaining({
        kind: "snapshot",
        resolvedRepositoryIdentityRoots: expect.any(Array),
      }),
    );
    let view: ThreadView | undefined;
    const changes = new Set<string>();
    for (const raw of frames.flatMap((frame) => frame.values)) {
      const frame = Schema.decodeUnknownSync(ThreadFrame)(raw);
      if (frame.kind === "snapshot") view = new ThreadView(frame.projection);
      if (frame.kind === "event") {
        const change = view ? yield* view.apply(frame.event) : undefined;
        if (change && change !== "refetch") changes.add(change.kind);
      }
    }
    expect(changes).toContain("item");
    expect(view?.snapshot().runs.some(({ phase }) => phase === "completed")).toBe(true);
    expect(view?.snapshot().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "user", text: "Say PEA_FIXTURE" }),
        expect.objectContaining({ kind: "assistant", text: "PEA_FIXTURE" }),
      ]),
    );
    expect(view).toBeDefined();
    expect(
      view &&
        (yield* view.apply({
          type: "invalidates-projection",
          threadId: view.snapshot().ref,
          payload: {},
        })),
    ).toBe("refetch");
  }),
);

const exec = promisify(execFile);
async function processTree(root: number) {
  let pairs: { pid: number; parent: number }[];
  if (process.platform === "win32") {
    const { stdout } = await exec(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress",
      ],
      { timeout: 8_000, windowsHide: true },
    );
    const rows = Schema.decodeUnknownSync(
      Schema.Array(
        Schema.Struct({
          ProcessId: Schema.Number,
          ParentProcessId: Schema.Number,
        }),
      ),
    )(JSON.parse(stdout));
    pairs = rows.map((row) => ({ pid: row.ProcessId, parent: row.ParentProcessId }));
  } else {
    const { stdout } = await exec("ps", ["-A", "-o", "pid=,ppid="], { timeout: 8_000 });
    pairs = stdout
      .trim()
      .split("\n")
      .map((line) => {
        const [pid, parent] = line.trim().split(/\s+/).map(Number);
        return { pid: pid!, parent: parent! };
      });
  }
  const pids = new Set([root]);
  for (const pid of pids) for (const pair of pairs) if (pair.parent === pid) pids.add(pair.pid);
  return [...pids];
}

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
};

const isolatedEngine = Effect.fn("T3Engine.isolatedTest")(function* (
  run: (
    engine: SessionEngine,
    binaryPath: string,
    sidecar: Effect.Success<ReturnType<typeof startSidecar>>,
  ) => Effect.Effect<void, unknown, import("effect/Scope").Scope>,
  options?: Partial<EngineOptions>,
) {
  const root = yield* Effect.tryPromise(() => mkdtemp(join(tmpdir(), "pe-t3-engine-")));
  const { binaryPath, ...provider } = yield* Effect.tryPromise(() => fixtureProvider(root));
  const pids = new Set<number>();
  let origin = "";
  yield* Effect.scoped(
    Effect.gen(function* () {
      const engineOptions = {
        baseDir: join(root, "t3"),
        workspaceRoot: join(root, "world"),
        ...provider,
        ...options,
      };
      const sidecar = yield* startSidecar(engineOptions.baseDir, engineOptions.env);
      const engine = yield* openEngineOnSidecar(engineOptions, sidecar);
      expect(engine.pid).toBeTypeOf("number");
      origin = engine.origin;
      for (const pid of yield* Effect.tryPromise(() => processTree(engine.pid!))) pids.add(pid);
      yield* run(engine, binaryPath, sidecar);
      for (const pid of yield* Effect.tryPromise(() => processTree(engine.pid!))) pids.add(pid);
    }),
  ).pipe(
    Effect.ensuring(
      Effect.promise(async () => {
        expect([...pids].filter(running)).toEqual([]);
        if (origin)
          await expect(fetch(origin, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
      }),
    ),
  );
});

effectTest(
  "the pinned sidecar projects managed Codex and preserves untouched environment secrets",
  () =>
    isolatedEngine((engine) =>
      Effect.gen(function* () {
        const root = yield* Effect.tryPromise(() => mkdtemp(join(tmpdir(), "pe-managed-codex-")));
        yield* engine.settings.updateSettings({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: "codex",
            instance: { driver: "codex", config: { setupMode: "managed", homePath: root } },
          },
        });
        const door = yield* makeAgentSettingsDoor(engine.settings, () => engine.providers);
        const codex = yield* door.read().pipe(
          Effect.map((snapshot) => snapshot.providers?.find(({ id }) => id === "codex")),
          Effect.repeat({
            until: (row) => row?.home === root,
            schedule: Schedule.spaced("250 millis"),
          }),
          Effect.timeout("20 seconds"),
        );
        expect(codex).toMatchObject({ home: root, canInstall: true, canSignIn: true });
        expect(codex?.installation?.phase).toBeDefined();
        expect(codex?.signIn?.phase).toBeDefined();
        const token = "isolated-fixture-secret-value";
        const write = yield* door.act({
          kind: "set-environment",
          instanceId: "codex",
          name: "PE_TEST_TOKEN",
          value: token,
          secret: true,
        });
        expect(JSON.stringify(write)).not.toContain(token);
        yield* door.act({ kind: "name-provider", instanceId: "codex", name: "Isolated Codex" });
        const after = yield* door.read();
        expect(after.providers?.find(({ id }) => id === "codex")).toMatchObject({
          displayName: "Isolated Codex",
          environment: [{ name: "PE_TEST_TOKEN", secret: true }],
        });
        expect(JSON.stringify(after)).not.toContain(token);
        expect(after.providers?.map(({ driver }) => driver)).toEqual(
          expect.arrayContaining(after.spec.drivers.map(({ driver }) => driver)),
        );
        const registry = (yield* door.act({
          kind: "name-provider",
          instanceId: "acpRegistry",
          name: "Test registry",
        })).providers?.find(({ id }) => id === "acpRegistry");
        expect(registry).toMatchObject({ enabled: false, displayName: "Test registry" });
      }),
    ),
  120_000,
);

const waitView = (
  engine: SessionEngine,
  session: SessionRef,
  match: (view: SessionView) => boolean,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<SessionView>();
      const unobserve = engine.observeSession(session, (value) => {
        if ("snapshot" in value && match(value.snapshot))
          Deferred.doneUnsafe(ready, Effect.succeed(value.snapshot));
      });
      yield* Effect.addFinalizer(() => Effect.sync(unobserve));
      return yield* Deferred.await(ready).pipe(Effect.timeout("60 seconds"));
    }),
  );
const request = (body: unknown) =>
  new Request("http://127.0.0.1", { method: "POST", body: JSON.stringify(body) });
const runForPrompt = (view: SessionView, text: string) => {
  const ref = view.items.find((item) => item.kind === "user" && item.text === text)?.run;
  return view.runs.find((run) => run.ref.turn === ref?.turn);
};
const act = (engine: SessionEngine, id: string, body: unknown) =>
  sessionDoor(engine, id).pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(request(body)),
    ),
    Effect.flatMap((response) =>
      Effect.tryPromise(() => HttpServerResponse.toWeb(response).json() as Promise<unknown>),
    ),
  );

effectTest(
  "pinned T3 round-trips roster acts through the host door and reading",
  () =>
    TestClock.withLive(
      isolatedEngine((engine, binaryPath, sidecar) =>
        Effect.gen(function* () {
          yield* activateFixture(engine, binaryPath);
          yield* engine.settings.updateSettings({
            patch: { textGenerationModelSelection: fixtureModel },
          });
          const sent = yield* act(engine, "agent-session.send", {
            draftRevision: "roster",
            text: "Summarize the duct sizing work",
            context: {},
            attachments: [],
            mode: "auto",
          }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(SendOutcome)));
          if (!sent.ok) return yield* Effect.die(sent.detail);
          const { session } = sent.value;
          yield* waitView(engine, session, (view) =>
            view.runs.some(({ phase }) => phase === "completed"),
          );

          const rows: SessionRow[] = [];
          const decode = Schema.decodeUnknownSync(Schema.Array(SessionRow));
          const release = observeEngine(engine, { kind: "agent-sessions" }, (frame) => {
            if (frame.kind !== "snapshot") return;
            const row = decode(frame.value).find(({ ref }) => ref === session);
            if (row) rows.push(row);
          });
          if (release) yield* Effect.addFinalizer(() => Effect.sync(release));
          const waitForRow = (from: number, match: (row: SessionRow) => boolean) =>
            Effect.sync(() => rows.slice(from).find(match)).pipe(
              Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (row) => !!row }),
              Effect.timeout("10 seconds"),
            );
          const organize = (action: RosterAct) =>
            act(
              engine,
              "agent-session.organize",
              Schema.encodeSync(OrganizeInput)({ session, act: action }),
            ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(OrganizeOutcome)));
          const roundTrip = (action: RosterAct, match: (row: SessionRow) => boolean) =>
            Effect.gen(function* () {
              const from = rows.length;
              expect(yield* organize(action), action.kind).toEqual({ ok: true, value: null });
              expect(yield* waitForRow(from, match), action.kind).toBeDefined();
            });

          yield* roundTrip({ kind: "pin" }, (row) => row.pinned && row.shelf === "active");
          yield* roundTrip({ kind: "unpin" }, (row) => !row.pinned);
          yield* roundTrip({ kind: "pin" }, (row) => row.pinned && row.shelf === "active");
          yield* roundTrip({ kind: "settle" }, (row) => row.shelf === "settled" && !row.pinned);
          yield* roundTrip({ kind: "unsettle" }, (row) => row.shelf === "active" && !row.pinned);
          const now = yield* Clock.currentTimeMillis;
          const until = DateTime.makeUnsafe(now + 60_000);
          yield* roundTrip(
            { kind: "snooze", until },
            (row) =>
              row.shelf === "snoozed" &&
              row.snoozedUntil?.epochMilliseconds === until.epochMilliseconds,
          );
          yield* roundTrip(
            { kind: "unsnooze" },
            (row) => row.shelf === "active" && !row.snoozedUntil,
          );
          const shortSnooze = DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 4_000);
          yield* roundTrip(
            { kind: "snooze", until: shortSnooze },
            (row) => row.shelf === "snoozed",
          );
          expect(
            yield* waitForRow(
              rows.findLastIndex((row) => row.shelf === "snoozed") + 1,
              (row) => row.shelf === "active" && !row.snoozedUntil,
            ),
          ).toBeDefined();
          yield* roundTrip(
            { kind: "rename", title: "Duct review" },
            (row) => row.title === "Duct review",
          );
          yield* roundTrip({ kind: "regenerateTitle" }, (row) => row.regeneratingTitle === true);
          const finished = yield* waitForRow(
            rows.findLastIndex((row) => row.regeneratingTitle) + 1,
            (row) => !row.regeneratingTitle,
          );
          expect(finished?.title).toBe("Duct sizing summary");
          yield* roundTrip({ kind: "autoSettle", enabled: false }, (row) => !row.autoSettle);
          yield* roundTrip({ kind: "autoSettle", enabled: true }, (row) => row.autoSettle);
          yield* roundTrip({ kind: "archive" }, (row) => row.archived);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const reconnected = yield* openEngineOnSidecar(
                { baseDir: "", workspaceRoot: "" },
                sidecar,
              );
              const archive = Deferred.makeUnsafe<readonly SessionRow[]>();
              const stop = reconnected.observeRoster((value) => {
                if (!("error" in value)) Deferred.doneUnsafe(archive, Effect.succeed(value));
              });
              yield* Effect.addFinalizer(() => Effect.sync(stop));
              expect(
                yield* Deferred.await(archive).pipe(Effect.timeout("10 seconds")),
              ).toContainEqual(expect.objectContaining({ ref: session, archived: true }));
            }),
          );
          yield* roundTrip({ kind: "restore" }, (row) => !row.archived);
        }),
      ),
    ),
  120_000,
);

effectTest(
  "pinned T3 projects workspace commands and delivers draft traits, skills and mention facts",
  () =>
    TestClock.withLive(
      isolatedEngine(
        (engine, binaryPath, sidecar) =>
          Effect.gen(function* () {
            const message = {
              draftRevision: "no-model",
              text: "Start a session",
              context: {},
              attachments: [],
              mode: "auto",
            };
            const send = () =>
              act(engine, "agent-session.send", message).pipe(
                Effect.map(Schema.decodeUnknownSync(SendOutcome)),
              );
            expect(yield* send()).toEqual({
              ok: false,
              refusal: "refused",
              detail: "Choose a model in the composer before starting a session.",
            });
            yield* activateFixture(engine, binaryPath);

            const ready = yield* Deferred.make<AgentModels>();
            const saved = yield* Deferred.make<AgentModels>();
            const decode = Schema.decodeUnknownSync(AgentModels);
            const release = observeEngine(engine, { kind: "agent-models" }, (frame) => {
              if (frame.kind !== "snapshot") return;
              const catalog = decode(frame.value);
              if (
                catalog.models.some(
                  (row) => row.instanceId === fixtureModel.instanceId && row.enabled,
                )
              )
                Deferred.doneUnsafe(ready, Effect.succeed(catalog));
              if (catalog.defaultModel) Deferred.doneUnsafe(saved, Effect.succeed(catalog));
            });
            yield* Effect.addFinalizer(() => Effect.sync(() => release?.()));
            const catalog = yield* Deferred.await(ready).pipe(Effect.timeout("30 seconds"));
            expect(catalog.defaultModel).toBeUndefined();
            expect(catalog.models).toContainEqual(
              expect.objectContaining({
                ...fixtureModel,
                provider: "Pea test provider",
                label: "Fixture Mini",
                enabled: true,
                traits: [
                  expect.objectContaining({
                    id: "reasoningEffort",
                    defaultValue: "medium",
                    choices: expect.arrayContaining([expect.objectContaining({ id: "high" })]),
                  }),
                  expect.objectContaining({
                    id: "serviceTier",
                    choices: expect.arrayContaining([expect.objectContaining({ id: "fast" })]),
                  }),
                ],
              }),
            );
            const alternate = { instanceId: fixtureModel.instanceId, model: "fixture-alternate" };
            expect(catalog.models).toContainEqual({
              ...alternate,
              provider: "Pea test provider",
              label: "Fixture Alternate",
              enabled: true,
            });
            const decodeOutcome = Schema.decodeUnknownSync(SetModelOutcome);
            expect(
              decodeOutcome(yield* act(engine, "agent-session.set-model", fixtureModel)),
            ).toEqual({ ok: true, value: fixtureModel });
            expect(
              (yield* Deferred.await(saved).pipe(Effect.timeout("10 seconds"))).defaultModel,
            ).toEqual(fixtureModel);

            const commandsReady = yield* Deferred.make<ComposerCommands>();
            const releaseCommands = observeEngine(
              engine,
              {
                kind: "agent-composer-commands",
                instanceId: fixtureModel.instanceId,
              },
              (frame) => {
                if (frame.kind !== "snapshot") return;
                const commands = Schema.decodeUnknownSync(ComposerCommands)(frame.value);
                if (commands.some((command) => command.name === "fixture-review"))
                  Deferred.doneUnsafe(commandsReady, Effect.succeed(commands));
              },
            );
            yield* Effect.addFinalizer(() => Effect.sync(() => releaseCommands?.()));
            const commands = yield* Deferred.await(commandsReady).pipe(
              Effect.timeout("30 seconds"),
            );
            expect(commands).toContainEqual(
              expect.objectContaining({ name: "compact", kind: "command" }),
            );
            expect(commands).toContainEqual({
              name: "fixture-review",
              kind: "skill",
              description: "Review fixture context",
            });
            expect(commands.map(({ name }) => name)).not.toContain("disabled-review");

            const choice = {
              ...fixtureModel,
              options: [
                { id: "reasoningEffort", value: "high" },
                { id: "serviceTier", value: "fast" },
              ],
            };
            const context = {
              skill: "fixture-review",
              mentions: [
                {
                  key: "fixture-duct",
                  kind: "document" as const,
                  title: "Fixture Duct",
                  takenAt: "2026-11-28T00:00:00Z",
                  facts: { marker: "pe-mention-model-payload" },
                },
              ],
            };
            const text = "/fixture-review composer-evidence @Fixture Duct";
            const sent = Schema.decodeUnknownSync(SendOutcome)(
              yield* act(engine, "agent-session.send", {
                ...message,
                text,
                context,
                model: choice,
              }),
            );
            if (!sent.ok || !sent.value.run) throw Error(JSON.stringify(sent));
            const session = sent.value.session;
            const completed = yield* waitView(
              engine,
              session,
              (view) => runForPrompt(view, text)?.phase === "completed",
            );
            expect(completed.model).toMatchObject(choice);
            expect(completed.items).toContainEqual(
              expect.objectContaining({ kind: "user", text, context }),
            );
            const reply = completed.items.find(
              (item) => item.kind === "assistant" && item.run.turn === sent.value.run?.turn,
            );
            expect(reply).toMatchObject({
              text: expect.stringContaining("pe-mention-model-payload"),
            });
            expect(reply).toMatchObject({ text: expect.stringContaining("<t3_context") });
            expect(reply).toMatchObject({ text: expect.stringContaining("$fixture-review") });
            expect(reply?.kind === "assistant" && JSON.parse(reply.text)).toMatchObject({
              effort: "high",
              tier: "fast",
            });

            // The pre-change payload kept the record in the thread, without giving the model a reference to it.
            const rpc = yield* connectT3(sidecar);
            const baseline = "composer-evidence without a reference";
            yield* rpc["orchestration.dispatchCommand"]({
              type: "message.dispatch",
              threadId: session,
              createdBy: "user",
              creationSource: "web",
              commandId: crypto.randomUUID(),
              messageId: crypto.randomUUID(),
              dispatchMode: { type: "start_immediately" },
              text: baseline,
              attachments: [],
              context: {
                version: 1,
                records: [
                  {
                    kind: "pea-context",
                    version: 1,
                    contextId: "unreferenced",
                    label: "Pea context",
                    payload: { mentions: context.mentions },
                  },
                ],
              },
            });
            const without = yield* waitView(
              engine,
              session,
              (view) => runForPrompt(view, baseline)?.phase === "completed",
            );
            const baselineReply = without.items.find(
              (item) =>
                item.kind === "assistant" &&
                item.run.turn === runForPrompt(without, baseline)?.ref.turn,
            );
            expect(baselineReply).toMatchObject({ text: expect.stringContaining(baseline) });
            expect(baselineReply).not.toMatchObject({
              text: expect.stringContaining("pe-mention-model-payload"),
            });
            const threadChoice = {
              ...choice,
              options: [
                { id: "reasoningEffort", value: "medium" },
                { id: "serviceTier", value: "fast" },
              ],
            };
            expect(
              decodeOutcome(
                yield* act(engine, "agent-session.set-model", { session, ...threadChoice }),
              ),
            ).toEqual({ ok: true, value: threadChoice });
            yield* waitView(
              engine,
              session,
              (view) =>
                view.model.options?.some(
                  ({ id, value }) => id === "reasoningEffort" && value === "medium",
                ) === true,
            );
            expect(
              decodeOutcome(
                yield* act(engine, "agent-session.set-model", { session, ...alternate }),
              ),
            ).toEqual({ ok: true, value: alternate });
            yield* waitView(engine, session, (view) => view.model.model === alternate.model);

            const first = yield* act(engine, "agent-session.send", {
              ...message,
              draftRevision: "another-draft",
            });
            const next = Schema.decodeUnknownSync(SendOutcome)(first);
            if (!next.ok) throw Error(JSON.stringify(next));
            expect((yield* engine.readSession(next.value.session)).model).toMatchObject(
              fixtureModel,
            );
          }),
        { model: undefined },
      ),
    ),
  150_000,
);

const activateFixture = Effect.fn("T3Engine.activateFixture")(function* (
  engine: SessionEngine,
  binaryPath: string,
) {
  yield* engine.settings.updateSettings({
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: fixtureModel.instanceId,
      instance: {
        driver: "codex",
        displayName: "Pea test provider",
        config: { binaryPath },
      },
    },
  });
  // updateSettings persists before the provider registry finishes activating the driver.
  yield* Effect.sleep("2 seconds");
});

const hostFixture = Effect.fn("T3Engine.hostFixture")(function* (
  omitDelegatedRows = false,
  inventory?: ReturnType<typeof sessionView>,
) {
  // bootHost gives authored content a fresh home, while the service receipt remains in the worker's state root.
  const productHome = process.env.PE_TOOLS_PRODUCT_HOME;
  const root = yield* Effect.tryPromise(() =>
    mkdtemp(join(process.env.PE_TEST_HOME_ROOT!, "t3-host-")),
  );
  const provider = yield* Effect.tryPromise(() => fixtureProvider(root));
  const ready = yield* Deferred.make<{
    engine: SessionEngine;
    sidecar: Effect.Success<ReturnType<typeof startSidecar>>;
    secret: string;
  }>();
  const restore = vi.spyOn(Engine, "openEngine").mockImplementation((options) =>
    Effect.gen(function* () {
      const configured = {
        ...options,
        baseDir: join(root, "t3"),
        model: provider.model,
        env: {
          ...options.env,
          ...provider.env,
          PE_TEST_CODEX_PRODUCT_HOME: productHome,
        },
      };
      const sidecar = yield* startSidecar(configured.baseDir, configured.env);
      const engine = yield* openEngineOnSidecar(configured, sidecar);
      yield* activateFixture(engine, provider.binaryPath).pipe(Effect.orDie);
      yield* Deferred.succeed(ready, {
        engine,
        sidecar,
        secret: options.env?.[T3_CONTEXT_SECRET_VARIABLE]!,
      });
      return omitDelegatedRows
        ? {
            ...engine,
            observeRoster: (emit: Parameters<SessionEngine["observeRoster"]>[0]) =>
              engine.observeRoster((rows) =>
                emit("error" in rows ? rows : rows.filter((row) => row.kind !== "delegated")),
              ),
          }
        : engine;
    }),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => restore.mockRestore()));
  const host = yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      bootHost({
        capabilities: { revit: inventory !== undefined },
        ...(inventory && {
          revitCompositionFactory: (_spa, origin) => ({
            provider: Layer.succeed(
              RevitBridge,
              detachedBridge({ list: Effect.succeed([inventory]) }),
            ),
            routes: Layer.unwrap(
              Effect.gen(function* () {
                const { work } = yield* ReadOwner;
                return yield* makeCallRoute(
                  undefined,
                  { workspace: work.workspace, workReads: work.reads },
                  { origin },
                );
              }),
            ),
          }),
        }),
        routeRegistrations: () => [
          {
            spec: {
              route: "sample",
              title: "Sample",
              description: "Fixture Work",
              schema: z.object({ count: z.number() }),
            },
          },
        ],
      }),
    ),
    (host) => Effect.promise(() => host.close()),
  );
  const { engine, sidecar, secret } = yield* Deferred.await(ready).pipe(
    Effect.timeout("90 seconds"),
  );
  const exportSession = (session: SessionRef) =>
    Effect.tryPromise(() =>
      fetch(`${host.base}/pe/threads/${encodeURIComponent(session)}/export`, {
        headers: { [HOST_CONTEXT_HEADER]: host.terminal },
        signal: AbortSignal.timeout(15_000),
      }),
    );
  return { engine, sidecar, exportSession, host, secret };
});

const writePrompt = (work: string, nativeChild = false) =>
  `${nativeChild ? "fixture-native-write" : "fixture-write"} ${JSON.stringify({
    key: bindWork("sample", null, work),
    seed: { count: 1 },
  })}`;

const sendFixture = Effect.fn("T3Engine.sendFixture")(function* (
  engine: SessionEngine,
  text: string,
  session?: SessionRef,
) {
  const sent = yield* engine.handle.send({
    session,
    draftRevision: text,
    text,
    attachments: [],
    context: {},
    mode: "auto",
  });
  if (!sent.ok) return yield* Effect.fail(sent);
  if (sent.value.run) return sent.value.run;
  const view = yield* waitView(engine, sent.value.session, (view) => !!runForPrompt(view, text));
  return runForPrompt(view, text)!.ref;
});
const settledFixture = (engine: SessionEngine, run: RunRef) =>
  waitView(engine, run.thread, (view) =>
    view.runs.some(({ ref, endedAt }) => ref.turn === run.turn && endedAt !== undefined),
  );
const toolReply = (view: SessionView, run: RunRef) => {
  const item = view.items.findLast(
    (item) => item.kind === "assistant" && item.run.turn === run.turn,
  );
  return item?.kind === "assistant" ? item.text : undefined;
};
const workReceipt = (run: RunRef, root = run) =>
  expect.objectContaining({
    body: {
      kind: "action",
      value: expect.objectContaining({
        key: "work.start",
        state: "succeeded",
        caller: expect.objectContaining({ kind: "pea", thread: run.thread, run, root }),
      }),
    },
  });

effectTest(
  "a pinned T3 composer send admits only the chosen document to a thread-bound Page",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const inventory = sessionView({
          sessionId: "fixture-revit",
          connected: true,
          state: {
            openDocuments: [
              { openId: "A", key: fixtureDocumentKey("document-a") },
              { openId: "B", key: fixtureDocumentKey("document-b") },
            ],
          },
        });
        const [a, b] = inventory.state!.openDocuments;
        const key = documentKeySchema.parse(a!.key);
        const { engine, host } = yield* hostFixture(false, inventory);
        const text = `fixture-write ${JSON.stringify({
          key: bindWork("sample", key, "chosen-document"),
          seed: { count: 1 },
          expectedDocument: key,
        })}`;
        const headers = {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: host.terminal,
        };
        // The fixture reports ready before host provider registration returns to the send door.
        yield* Effect.tryPromise(() =>
          expect
            .poll(async () => {
              const response = await fetch(`${host.base}/pe/agent-settings`, { headers });
              await response.text();
              return response.status;
            })
            .toBe(200),
        );
        const sent = yield* Effect.tryPromise(async () => {
          const response = await fetch(`${host.base}/pe/agent-sessions/send`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              draftRevision: text,
              text,
              attachments: [],
              context: { targets: [{ request: { kind: "document", key } }] },
              mode: "auto",
            }),
          });
          return Schema.decodeUnknownSync(SendOutcome)(await response.json());
        });
        if (!sent.ok) return yield* Effect.fail(sent);
        const thread = sent.value.session;
        const slot = { kind: "thread", thread } as const;
        const target = (document: NonNullable<typeof a>) =>
          ({
            kind: "document",
            key: documentKeySchema.parse(document.key),
            fence: document.fence!,
          }) as const;
        expect(admitPage(slot, target(a!), "/pages/carriage/act")).toMatchObject({
          kind: "grant",
          thread,
        });
        expect(() => admitPage(slot, target(b!), "/pages/carriage/act")).toThrow(
          expect.objectContaining({ problem: "grant.required" }),
        );
        const view = yield* waitView(engine, thread, (view) =>
          view.runs.some(({ endedAt }) => endedAt !== undefined),
        );
        expect(toolReply(view, view.runs[0]!.ref)).toMatch(/"ok"\s*:\s*true/);
      }),
    ),
  120_000,
);

effectTest(
  "a queued document becomes Pea's default only when its turn starts",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const a = fixtureDocumentKey("queue-document-a");
        const b = fixtureDocumentKey("queue-document-b");
        const inventory = sessionView({
          sessionId: "fixture-revit",
          connected: true,
          state: {
            openDocuments: [
              { openId: "A", key: a },
              { openId: "B", key: b },
            ],
          },
        });
        const { host, engine, secret } = yield* hostFixture(false, inventory);
        const headers = {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: host.terminal,
        };
        yield* Effect.tryPromise(() =>
          expect
            .poll(async () => {
              const response = await fetch(`${host.base}/pe/agent-settings`, { headers });
              await response.text();
              return response.status;
            })
            .toBe(200),
        );
        const send = (key: typeof a, session?: SessionRef) =>
          Effect.tryPromise(async () => {
            const response = await fetch(`${host.base}/pe/agent-sessions/send`, {
              method: "POST",
              headers,
              body: JSON.stringify({
                draftRevision: crypto.randomUUID(),
                text: `Keep running in ${key}`,
                session,
                attachments: [],
                context: { targets: [{ request: { kind: "document", key } }] },
                mode: "auto",
              }),
            });
            return Schema.decodeUnknownSync(SendOutcome)(await response.json());
          });
        const first = yield* send(a);
        if (!first.ok || !first.value.run) return yield* Effect.fail(first);
        const { session, run } = first.value;
        const running = (turn: string) =>
          waitView(engine, session, (view) =>
            view.runs.some((run) => run.ref.turn === turn && run.phase === "running"),
          );
        yield* running(run.turn);
        const defaultDocument = Effect.gen(function* () {
          const { context } = yield* exchangeT3Context(secret, { kind: "shell", thread: session });
          return yield* Effect.tryPromise(async () => {
            const response = await fetch(`${host.base}/pe/scope/self`, {
              headers: { [HOST_CONTEXT_HEADER]: context },
            });
            expect(response.status).toBe(200);
            const scope = await response.json();
            return scope.targets[0]?.request.key;
          });
        });
        expect(yield* defaultDocument).toBe(a);
        const second = yield* send(b, session);
        if (!second.ok || !second.value.queued) return yield* Effect.fail(second);
        expect(yield* defaultDocument).toBe(a);

        expect(yield* engine.handle.cancel({ session, run })).toMatchObject({ ok: true });
        yield* waitView(engine, session, (view) => !view.delivery.busy);
        const queued = second.value.queued;
        expect(
          yield* engine.handle.promoteQueued({
            session,
            id: queued,
            to: { kind: "start" },
          }),
        ).toMatchObject({ ok: true });
        yield* running(queued);
        expect(yield* defaultDocument).toBe(b);
      }),
    ),
  120_000,
);

effectTest(
  "pinned Codex attributes a native subagent's Pea MCP write to its spawning run",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const { engine, exportSession } = yield* hostFixture();
        const run = yield* sendFixture(engine, writePrompt("native-child", true));
        const view = yield* settledFixture(engine, run);
        expect(view.children).toContainEqual(expect.objectContaining({ kind: "subagent" }));
        expect(toolReply(view, run)).toMatch(/"ok"\s*:\s*true/);
        const response = yield* exportSession(run.thread);
        const archive = threadExportSchema.parse(yield* Effect.tryPromise(() => response.json()));
        expect(archive.runs.find(({ ref }) => ref.turn === run.turn)?.receipts).toContainEqual(
          workReceipt(run),
        );
      }),
    ),
  120_000,
);

effectTest(
  "pinned Codex sends Pea MCP writes under both consecutive runs",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const { engine, exportSession } = yield* hostFixture();
        const first = yield* sendFixture(engine, writePrompt("first"));
        const firstView = yield* settledFixture(engine, first);
        const second = yield* sendFixture(engine, writePrompt("second"), first.thread);
        const secondView = yield* settledFixture(engine, second);
        for (const [run, view] of [
          [first, firstView],
          [second, secondView],
        ] as const) {
          const reply = toolReply(view, run);
          expect.soft(reply, run.turn).toMatch(/"ok"\s*:\s*true/);
        }
        const response = yield* exportSession(first.thread);
        const archive = threadExportSchema.parse(yield* Effect.tryPromise(() => response.json()));
        for (const run of [first, second]) {
          expect
            .soft(archive.runs.find(({ ref }) => ref.turn === run.turn)?.receipts)
            .toContainEqual(workReceipt(run));
        }
      }),
    ),
  120_000,
);

effectTest(
  "pinned T3 child rows open and export the delegated session and its receipts",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        // A child opened from its parent remains exportable without a matching roster row.
        const { engine, sidecar, exportSession } = yield* hostFixture(true);
        const root = yield* sendFixture(engine, "Keep running as parent");
        const rpc = yield* connectT3(sidecar);
        const state = yield* rpc["orchestration.getThreadProjection"]({ threadId: root.thread });
        const parentNodeId = state.runs.find((run) => run.id === root.turn)?.rootNodeId;
        if (!parentNodeId) return yield* Effect.fail("Root run has no execution node");
        yield* rpc["orchestration.dispatchCommand"]({
          type: "delegated_task.request",
          commandId: `command:mcp:${crypto.randomUUID()}:delegate-task:${crypto.randomUUID()}`,
          parentThreadId: root.thread,
          parentRunId: root.turn,
          parentNodeId,
          task: writePrompt("child"),
          title: "Fixture child",
          modelSelection: fixtureModel,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const parent = yield* waitView(engine, root.thread, (view) => view.children.length > 0);
        const child = parent.children[0]!.ref;
        const view = yield* waitView(
          engine,
          child,
          (view) =>
            view.lineage.parentTitle === parent.title &&
            view.runs.some(({ endedAt }) => endedAt !== undefined),
        );
        expect(view.lineage).toMatchObject({
          root: root.thread,
          parent: root.thread,
          parentTitle: parent.title,
          kind: "subagent",
        });
        const response = yield* exportSession(child);
        const body = yield* Effect.tryPromise(() => response.json());
        expect(response.status, JSON.stringify(body)).toBe(200);
        const archive = threadExportSchema.parse(body);
        expect(archive.threadId).toBe(child);
        const run = view.runs[0]!.ref;
        expect(archive.runs.find(({ ref }) => ref.turn === run.turn)?.receipts).toContainEqual(
          workReceipt(run, root),
        );
        const missing = yield* exportSession(SessionRef.make("missing-fixture-session"));
        expect(missing.status, yield* Effect.tryPromise(() => missing.text())).toBe(404);
      }),
    ),
  120_000,
);

effectTest(
  "pinned sidecar round-trips settings, settles and cancels fixture turns, and reaps its provider tree",
  () => {
    const facts: RunBindingEvent[] = [];
    const closed: RunRef[] = [];
    const gateway = "https://gateway.test";
    const available = {
      gateway,
      models: [
        {
          id: fixtureModel.model,
          endpoints: ["/v1/responses"],
          requiresClientAuth: false,
        },
      ],
    };
    let reading: typeof available | undefined = available;
    return TestClock.withLive(
      isolatedEngine(
        (engine, binaryPath) =>
          Effect.gen(function* () {
            const release = observeEngine(engine, { kind: "agent-sessions" }, (frame) =>
              expect(frame).toMatchObject({ kind: "snapshot", value: [] }),
            );
            expect(release).toBeTypeOf("function");
            release?.();
            const settings = yield* makeAgentSettingsDoor(engine.settings);
            const before = (yield* settings.read()).values.promptSuggestionsEnabled;
            expect(before).toBeTypeOf("boolean");
            const changed = yield* settings.act({
              kind: "field",
              path: ["promptSuggestionsEnabled"],
              value: !before,
            });
            expect(changed.values.promptSuggestionsEnabled).toBe(!before);
            expect((yield* settings.read()).values.promptSuggestionsEnabled).toBe(!before);
            expect((yield* settings.read()).values).toMatchObject({
              sidebarAutoSettleAfterDays: 7,
              sidebarAutoSettleOnMerge: true,
            });
            for (const [path, value] of [
              ["sidebarAutoSettleAfterDays", null],
              ["sidebarAutoSettleAfterDays", 90],
              ["sidebarAutoSettleOnMerge", false],
            ] as const) {
              yield* settings.act({ kind: "field", path: [path], value });
              expect((yield* settings.read()).values[path]).toBe(value);
            }
            yield* activateFixture(engine, binaryPath);
            const timelineDocument = documentKeySchema.parse("timeline-model");
            const send = (text: string, session: SessionRef) =>
              act(engine, "agent-session.send", {
                draftRevision: crypto.randomUUID(),
                text,
                session,
                attachments: [],
                context: { targets: [{ request: { kind: "document", key: timelineDocument } }] },
                mode: "auto",
              }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(SendOutcome)));
            const staged = yield* act(engine, "agent-session.stage-asset", {
              name: "fixture.png",
              mimeType: "image/png",
              bytes:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
            }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(StageAssetOutcome)));
            if (!staged.ok) return yield* Effect.fail(staged);
            const context = {
              targets: [
                { request: { kind: "document" as const, key: "fixture" }, label: "Fixture" },
              ],
              mentions: [
                {
                  key: "fixture-document",
                  kind: "document",
                  title: "Fixture document",
                  facts: {},
                  takenAt: "2026-11-26T00:00:00Z",
                },
              ],
              workLinks: ["fixture-work"],
            };
            const firstDraft = {
              draftRevision: crypto.randomUUID(),
              text: "Say PEA_FIXTURE",
              attachments: [staged.value],
              context,
              mode: "auto",
            };
            const first = yield* act(engine, "agent-session.send", firstDraft).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(SendOutcome)),
            );
            if (!first.ok) return yield* Effect.fail(first);
            const session = first.value.session;
            const settled = yield* waitView(
              engine,
              session,
              (view) => view.runs.at(-1)?.phase === "completed",
            );
            reading = undefined;
            const replay = yield* act(engine, "agent-session.send", firstDraft).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(SendOutcome)),
            );
            expect(replay).toMatchObject({
              ok: true,
              value: { session, run: { thread: session, turn: settled.runs.at(-1)?.ref.turn } },
            });
            reading = available;
            expect(settled.items).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ kind: "user", attachments: [staged.value], context }),
                expect.objectContaining({
                  kind: "assistant",
                  text: "PEA_FIXTURE_IMAGE shell=t3",
                }),
              ]),
            );
            const next = yield* send("Keep running", session);
            expect(next).toMatchObject({ ok: true });
            const during = yield* waitView(
              engine,
              session,
              (view) => view.runs.at(-1)?.phase === "running",
            );
            const run = during.runs.at(-1)!.ref;
            expect(during.delivery).toEqual({ busy: true, steerBlocked: false, run });
            const nativePair = (event: RunBindingEvent) =>
              event.kind === "run" &&
              event.ref.thread === run.thread &&
              event.ref.turn === run.turn &&
              event.phase === "running" &&
              event.codex !== undefined;
            yield* Effect.whileLoop({
              while: () => !facts.some(nativePair),
              body: () => Effect.sleep("25 millis"),
              step: () => {},
            }).pipe(Effect.timeout("10 seconds"));
            const lateStop = yield* engine.handle.cancel({
              session,
              run: settled.runs.at(-1)!.ref,
            });
            expect(lateStop).toMatchObject({ ok: false, refusal: "stale" });
            expect(yield* engine.handle.cancel({ session })).toMatchObject({
              ok: false,
              refusal: "stale",
            });
            expect(closed).toEqual([]);
            expect((yield* engine.readSession(session)).runs.at(-1)?.phase).toBe("running");
            const queue = (text: string) =>
              engine.handle.send({
                session,
                draftRevision: crypto.randomUUID(),
                text,
                attachments: [],
                context: {},
                mode: "queue",
              });
            const one = yield* queue("Queued one");
            const two = yield* queue("Queued two");
            if (!one.ok || !one.value.queued || !two.ok || !two.value.queued)
              return yield* Effect.fail({ one, two });
            const oneId = one.value.queued;
            const twoId = two.value.queued;
            yield* waitView(
              engine,
              session,
              (view) => view.queue.map(({ id }) => id).join() === [oneId, twoId].join(),
            );
            const edited = yield* act(engine, "agent-session.edit-queued", {
              session,
              id: twoId,
              draftRevision: "edit-1",
              text: "Queued two edited",
              attachments: [staged.value],
              context,
            });
            expect(edited).toEqual({ ok: true, value: null });
            yield* waitView(
              engine,
              session,
              (view) =>
                view.queue[1]?.text === "Queued two edited" &&
                view.queue[1].context.workLinks?.[0] === "fixture-work" &&
                view.queue[1].attachments[0] === staged.value,
            );
            const promote = (id: string, to: { kind: "start" } | { kind: "steer"; run: RunRef }) =>
              act(engine, "agent-session.promote-queued", { session, id, to });
            expect(
              yield* promote(twoId, { kind: "steer", run: settled.runs.at(-1)!.ref }),
            ).toMatchObject({
              ok: false,
              refusal: "stale",
            });
            expect(yield* promote(twoId, { kind: "steer", run })).toEqual({
              ok: true,
              value: null,
            });
            const steered = yield* waitView(
              engine,
              session,
              (view) =>
                view.queue.length === 1 &&
                view.queue[0]?.id === oneId &&
                view.items.some(
                  (item) =>
                    item.kind === "user" &&
                    item.text === "Queued two edited" &&
                    item.run?.turn === run.turn,
                ),
            );
            expect(steered.items).toContainEqual(
              expect.objectContaining({
                text: "Queued two edited",
                run,
                attachments: [staged.value],
                context,
              }),
            );
            expect(yield* promote(twoId, { kind: "steer", run })).toMatchObject({
              ok: false,
              refusal: "missing",
            });

            const cancelFiber = yield* act(engine, "agent-session.cancel", { session, run }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(CancelOutcome)),
              Effect.forkScoped,
            );
            yield* waitView(
              engine,
              session,
              (view) => view.queueHeld && view.delivery.busy && view.delivery.steerBlocked,
            );
            const duringStop = yield* engine.handle.send({
              session,
              draftRevision: "during-stop",
              text: "Draft during Stop",
              attachments: [],
              context: {},
              mode: "steer",
            });
            expect(duringStop).toMatchObject({ ok: true, value: { queued: expect.any(String) } });
            const cancelled = yield* Fiber.join(cancelFiber);
            expect(cancelled).toMatchObject({ ok: true, value: { stopped: [run] } });
            expect(closed).toEqual([run]);
            const stopped = yield* waitView(engine, session, (view) => {
              const phase = view.runs.find(({ ref }) => ref.turn === run.turn)?.phase;
              return phase === "interrupted" || phase === "cancelled";
            });
            // The Timeline's Pea lane reads this same view: the stopped run is a span, not a success.
            const stoppedRow = projectShellTimeline(
              timelineDocument,
              [],
              [],
              [{ view: stopped }],
            ).events.find((event) => event.kind === "pea-run" && event.run.turn === run.turn);
            expect(stoppedRow).toMatchObject({
              run,
              phase: expect.stringMatching(/^(interrupted|cancelled)$/),
              at: expect.any(Number),
              endedAt: expect.any(Number),
            });
            expect(facts).toContainEqual(
              expect.objectContaining({
                kind: "run",
                ref: run,
                phase: "running",
                codex: { thread: expect.any(String), turn: expect.any(String) },
              }),
            );

            yield* waitView(engine, session, (view) => !view.delivery.busy && !view.queue.length);
            const holdingText = "Keep running for queue hold";
            const holding = yield* send(holdingText, session);
            if (!holding.ok) return yield* Effect.fail(holding);
            const holdingView = yield* waitView(
              engine,
              session,
              (view) => runForPrompt(view, holdingText)?.phase === "running",
            );
            const holdingRun = runForPrompt(holdingView, holdingText)!.ref;
            const earlier = yield* queue("First held message");
            const selected = yield* queue("Keep running selected held message");
            if (!earlier.ok || !earlier.value.queued || !selected.ok || !selected.value.queued)
              return yield* Effect.fail({ earlier, selected });
            expect(yield* engine.handle.cancel({ session, run: holdingRun })).toMatchObject({
              ok: true,
            });
            yield* waitView(engine, session, (view) => !view.delivery.busy && view.queueHeld);
            expect(yield* promote(selected.value.queued, { kind: "start" })).toEqual({
              ok: true,
              value: null,
            });
            yield* waitView(
              engine,
              session,
              (view) =>
                !view.queueHeld &&
                view.queue[0]?.id === earlier.value.queued &&
                view.runs.some(
                  (run) => run.ref.turn === selected.value.queued && run.phase === "running",
                ),
            );
          }),
        {
          gatewayCatalog: {
            routes: new Map([
              [fixtureModel.instanceId, { endpoint: "/v1/responses", credential: "gateway-key" }],
            ]),
            read: Effect.sync(() => reading),
          },
          bindRuns: (feed) =>
            Effect.acquireRelease(
              Effect.sync(() =>
                feed.subscribe((event) => {
                  facts.push(event);
                }),
              ),
              (unsubscribe) => Effect.sync(unsubscribe),
            ).pipe(
              Effect.as({
                closePeRunAuthority: (ref) =>
                  Effect.sync(() => {
                    closed.push(ref);
                  }),
              }),
            ),
        },
      ),
    );
  },
  240_000,
);

effectTest(
  "T3 v0.1.13 Stop interrupts a late child, while Pe fences exact runs and a later human turn completes",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const runs = yield* RunRegistry;
        const secret = "fixture-exchange-credential";
        const fenced = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const closed: RunRef[] = [];
        yield* isolatedEngine(
          (engine, binaryPath, sidecar) =>
            Effect.gen(function* () {
              yield* activateFixture(engine, binaryPath);
              const rpc = yield* connectT3(sidecar);
              const readEvidence = Effect.fn("T3Engine.fixtureEvidence")(function* (ref: RunRef) {
                const state = yield* rpc["orchestration.getThreadProjection"]({
                  threadId: ref.thread,
                });
                const run = state.runs.find((candidate) => candidate.id === ref.turn);
                const turn = state.providerTurns.findLast(
                  (candidate) => candidate.runAttemptId === run?.activeAttemptId,
                );
                const thread =
                  turn?.nativeThreadRef?.nativeId ??
                  state.providerThreads.find((candidate) => candidate.id === turn?.providerThreadId)
                    ?.nativeThreadRef?.nativeId;
                if (thread && turn?.nativeTurnRef?.nativeId)
                  return { kind: "codex" as const, thread, turn: turn.nativeTurnRef.nativeId };
              });
              const evidence = (ref: RunRef) =>
                readEvidence(ref).pipe(
                  Effect.repeat({ while: (pair) => !pair, schedule: Schedule.spaced("25 millis") }),
                  Effect.timeout("10 seconds"),
                  Effect.flatMap((pair) =>
                    pair ? Effect.succeed(pair) : Effect.fail("Missing Codex identity"),
                  ),
                );
              const rootSend = yield* engine.handle.send({
                draftRevision: "root",
                text: "Keep running root",
                attachments: [],
                context: {},
                mode: "auto",
              });
              if (!rootSend.ok || !rootSend.value.run) return yield* Effect.fail(rootSend);
              const root = rootSend.value.run;
              yield* waitView(engine, root.thread, (view) => view.runs.at(-1)?.phase === "running");
              const state = yield* rpc["orchestration.getThreadProjection"]({
                threadId: root.thread,
              });
              const parentNodeId = state.runs.find((run) => run.id === root.turn)?.rootNodeId;
              if (!parentNodeId) return yield* Effect.fail("Root run has no execution node");
              const delegate = Effect.fn("T3Engine.delegateFixture")(function* (title: string) {
                yield* rpc["orchestration.dispatchCommand"]({
                  type: "delegated_task.request",
                  commandId: crypto.randomUUID(),
                  parentThreadId: root.thread,
                  parentRunId: root.turn,
                  parentNodeId,
                  task: `Keep running ${title}`,
                  title,
                  modelSelection: fixtureModel,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  createdBy: "agent",
                  creationSource: "mcp",
                });
                const parent = yield* waitView(engine, root.thread, (view) =>
                  view.children.some((child) => child.title === title),
                );
                const session = parent.children.find((child) => child.title === title)!.ref;
                const child = yield* waitView(
                  engine,
                  session,
                  (view) => view.runs.at(-1)?.phase === "running",
                );
                return child.runs.at(-1)!.ref;
              });
              const original = yield* delegate("original child");
              const originalEvidence = yield* evidence(original);
              const rootEvidence = yield* evidence(root);
              const rootContext = yield* exchangeT3Context(secret, rootEvidence);
              const admit = (context: string) =>
                callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: context });
              expect(admit(rootContext.context)).toHaveProperty("caller");
              const stop = yield* engine.handle
                .cancel({ session: root.thread, run: root })
                .pipe(Effect.forkScoped);
              yield* Deferred.await(fenced).pipe(Effect.timeout("15 seconds"));
              expect(closed).toEqual([root, original]);
              const later = yield* delegate("later child");
              const laterEvidence = yield* evidence(later);
              expect(admit(rootContext.context)).toMatchObject({ refusal: { code: "run.closed" } });
              for (const captured of [rootEvidence, originalEvidence, laterEvidence])
                expect(yield* Effect.result(exchangeT3Context(secret, captured))).toMatchObject({
                  _tag: "Failure",
                  failure: { code: "run.closed" },
                });
              yield* Deferred.succeed(release, undefined);
              expect(yield* Fiber.join(stop)).toEqual({
                ok: true,
                value: { stopped: [root, original] },
              });
              const interrupted = (ref: RunRef) =>
                waitView(engine, ref.thread, (view) =>
                  view.runs.some((run) => run.ref.turn === ref.turn && run.phase === "interrupted"),
                );
              yield* interrupted(root);
              yield* interrupted(original);
              yield* interrupted(later);
              expect(closed).toEqual([root, original]);
              const humanText = "Say PEA_FIXTURE after Stop";
              const human = yield* engine.handle.send({
                session: root.thread,
                draftRevision: "human-after-stop",
                text: humanText,
                attachments: [],
                context: {},
                mode: "auto",
              });
              if (!human.ok) return yield* Effect.fail(human);
              const settled = yield* waitView(
                engine,
                root.thread,
                (view) => runForPrompt(view, humanText)?.endedAt !== undefined,
              );
              const humanRun = runForPrompt(settled, humanText)!;
              expect(humanRun.ref).not.toEqual(root);
              expect(humanRun.phase).toBe("completed");
              expect(settled.items).toContainEqual(
                expect.objectContaining({
                  kind: "assistant",
                  run: humanRun.ref,
                  text: "PEA_FIXTURE",
                }),
              );
            }),
          {
            bindRuns: (feed) =>
              attachRunBinding(feed, secret).pipe(
                Effect.provideService(RunRegistry, runs),
                Effect.map((binding) => ({
                  closePeRunAuthority: (ref: RunRef) =>
                    Effect.gen(function* () {
                      binding.closePeRunAuthority(ref);
                      closed.push(ref);
                      if (closed.length !== 2) return;
                      yield* Deferred.succeed(fenced, undefined);
                      yield* Deferred.await(release);
                    }),
                })),
              ),
          },
        );
      }).pipe(Effect.provide(RunRegistry.layer)),
    ),
  240_000,
);
