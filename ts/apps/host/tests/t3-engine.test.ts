import {
  readCredential,
  reveal as revealCredential,
  type Secret,
} from "@pe/host-contracts/credential-read";
import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { NodeServices } from "@effect/platform-node";
import * as SharedKeys from "@pe/host-contracts/shared-keys";
import * as ProductPaths from "@pe/host-contracts/product-paths";
import { stateRoot, stateTree } from "@pe/host-contracts/service-identity";
import * as Ownership from "../src/host-ownership.ts";
import * as EnginePath from "../src/engine/engine-path.ts";
import { openHostEngine } from "../src/engine/production.ts";
import { openKeyFingerprint } from "../src/engine/inference-secrets.ts";
import { startHostEngine } from "../src/engine/background.ts";
import * as BrowserLaunch from "../src/chat-browser-launch.ts";
import {
  checkEngineBrowserPolicy,
  stageDisabledEngineBrowser,
} from "../src/engine/browser-policy.ts";
import { execFile } from "node:child_process";
import syncFiles, { constants } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as filesystem from "node:fs/promises";
import { mkdtempSync, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, normalize } from "node:path";
import { promisify } from "node:util";
import {
  Clock,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { beforeAll, beforeEach, expect, vi } from "vite-plus/test";
import { z } from "zod";
import { bindWork, documentKeySchema, readingKey, threadExportSchema } from "@pe/agent-contracts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { T3_CONTEXT_SECRET_VARIABLE } from "@pe/runtime/context";
import {
  fixtureChoice,
  fixtureModel,
  fixtureProvider,
  fixtureLanes,
  fixtureGatewayLane,
  fixtureHome,
} from "./fixtures/t3-engine/provider.ts";
import { captureLogs, detachedBridge, effectTest, sessionView } from "./effect-test.ts";
import { bootHost } from "./real-server.ts";
import {
  Lanes,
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
  type Lane,
  type LaneId,
  type LaneChoice,
} from "@pe/agent-contracts/pea-session";
import { makeAgentSettingsDoor } from "../src/engine/agent-settings.ts";
import { ReadOwner } from "../src/builtin-inputs.ts";
import { makeCallRoute } from "../src/call-route.ts";
import { callerOf, exchangeT3Context, mintBrowserContext } from "../src/control.ts";
import { attachRunBinding, type RunBindingEvent } from "../src/engine/run-binding.ts";
import { RunRegistry } from "../src/run-registry.ts";
import {
  openEngineOnSidecar,
  type EngineOptions,
  type SessionEngine,
} from "../src/engine/engine.ts";
import { laneRoute } from "../src/engine/lanes.ts";
import { codexLaneArgs } from "../src/t3-provider-homes.ts";
import * as Engine from "../src/engine/engine.ts";
import { observeEngine, sessionDoor } from "../src/engine/host.ts";
import { connectT3, T3SettingsFailure } from "../src/engine/rpc.ts";
import * as Rpc from "../src/engine/rpc.ts";
import { sidecarExecutable, startSidecar } from "../src/engine/sidecar.ts";
import { projectShellTimeline } from "../src/reads/shell-timeline.ts";
import { sessionRows, ThreadView } from "../src/engine/view.ts";
import { ShellFrame, ThreadFrame } from "../src/engine/wire.ts";
import { versionEvidence } from "../src/engine/diagnostic.ts";

import type { BrowserPage, BrowserSession } from "@pe/browser";

const seedFixtureT3 = (baseDir: string) =>
  Effect.tryPromise(async () => {
    const userdata = join(baseDir, "userdata");
    await mkdir(userdata, { recursive: true });
    try {
      await writeFile(
        join(userdata, "settings.json"),
        JSON.stringify({ enableProviderUpdateChecks: false }),
        { flag: "wx" },
      );
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  });
const fixtureSidecar = (...args: Parameters<typeof startSidecar>) =>
  seedFixtureT3(args[0]).pipe(Effect.orDie, Effect.andThen(startSidecar(...args)));

beforeAll(async () => {
  const executable = sidecarExecutable();
  try {
    if (!(await filesystem.stat(executable)).isFile()) throw Error("Expected a file");
    await access(executable, constants.X_OK);
  } catch {
    throw Error(`sidecar not present: ${executable}. Run pnpm install from ts to stage it.`);
  }
});

const windowsTest = effectTest.skipIf(process.platform !== "win32", "Windows provider launchers");

beforeEach(() => {
  // Keep firm resolution inside the fixture even on desks with the shared drive mounted.
  const saved = process.env.PE_TOOLS_SHARED_ROOT;
  process.env.PE_TOOLS_SHARED_ROOT = join(process.env.PE_TEST_HOME_ROOT!, "no-firm-fixture");
  return () => {
    if (saved === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
    else process.env.PE_TOOLS_SHARED_ROOT = saved;
  };
});

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));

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
      sessionRows(
        new Map([thread, ...related].map((row) => [row.id, row])),
        12_000,
        () => undefined,
      )[0]?.shelf;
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
    const run = { ...source, status: "running" as const, activeAttemptId: "observed-attempt" };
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
    const childRun = { ...run, id: "child-run", activeAttemptId: "child-attempt" };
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
        baseDir: mkdtempSync(join(tmpdir(), "pe-t3-engine-")),
        receiptRoot: stateFixture(mkdtempSync(join(tmpdir(), "pe-t3-receipts-"))),
        workspaceRoot: "",
        lanes: fixtureLanes,
        bindRuns: () => Effect.succeed({ closePeRunAuthority: fence }),
      },
      {
        origin: "http://127.0.0.1",
        bearer: readCredential("fixture:t3-engine.test:0", () => "fixture"),
        pid: undefined,
        environment: "fixture-env",
      },
    );
    expect(
      yield* engine.handle.cancel({
        session,
        target: { run: { thread: session, turn: run.id }, attempt: run.activeAttemptId },
      }),
    ).toMatchObject({ ok: false, refusal: "stale" });
    expect(get).toHaveBeenCalledTimes(3);
    expect(fence).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();

    const idle = { ...before, runs: [{ ...run, status: "completed" as const }] };
    get
      .mockReturnValueOnce(Effect.succeed(idle))
      .mockReturnValueOnce(Effect.succeed(childView))
      .mockReturnValueOnce(Effect.succeed(idle));
    const stopped = [
      { thread: session, turn: run.id },
      { thread: child, turn: childRun.id },
    ];
    expect(yield* engine.handle.cancel({ session })).toEqual({ ok: true, value: { stopped } });
    expect(fence.mock.calls).toEqual([
      [{ ...stopped[0], attempt: run.activeAttemptId }],
      [{ ...stopped[1], attempt: childRun.activeAttemptId }],
    ]);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threadId: session, runId: run.id, type: "run.interrupt" }),
    );

    dispatch.mockClear();
    for (const instanceId of ["claudeAgent", "codex", "pea-claude"]) {
      const retired = Effect.succeed({
        ...idle,
        thread: {
          ...idle.thread,
          modelSelection: { instanceId, model: "previous-model" },
        },
      });
      get.mockReturnValueOnce(retired).mockReturnValueOnce(retired).mockReturnValueOnce(retired);
      expect((yield* engine.readSession(session)).model).toEqual({
        model: "previous-model",
        lane: {
          kind: "legacy",
          id: instanceId,
          engine: instanceId === "codex" ? "codex" : "claude",
        },
      });
      const refusal = {
        ok: false,
        refusal: "refused",
        detail: "This chat's setup is no longer available. Start a new chat to continue.",
      };
      expect(
        yield* engine.handle.send({
          session,
          draftRevision: `after-retirement-${instanceId}`,
          delivery: { kind: "send" as const },
          text: "Continue here",
          attachments: [],
          context: {},
        }),
      ).toEqual(refusal);
      expect(yield* engine.handle.setModel({ session, model: "new-model" })).toEqual(refusal);
    }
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
      | "subscribeServerConfig"
      | "orchestration.subscribeShell"
      | "orchestration.getArchivedShellSnapshot"
      | "orchestration.subscribeThread"
      | "orchestration.dispatchCommand"
    > = {
      subscribeServerConfig: () => Stream.never,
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
      {
        baseDir: "",
        receiptRoot: stateFixture(mkdtempSync(join(tmpdir(), "pe-t3-receipts-"))),
        workspaceRoot: "",
        lanes: fixtureLanes,
      },
      {
        origin: "http://127.0.0.1",
        bearer: readCredential("fixture:t3-engine.test:1", () => "fixture"),
        pid: undefined,
        environment: "fixture-env",
      },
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

effectTest("a missing chat publishes absence once without opening a transcript subscription", () =>
  Effect.gen(function* () {
    const fixture = yield* Effect.tryPromise(() =>
      readFile(new URL("./fixtures/t3-engine/v0.1.13.ndjson", import.meta.url), "utf8"),
    );
    const shell = Schema.decodeUnknownSync(chunk)(JSON.parse(fixture.split("\n")[0]!));
    const roster = Schema.decodeUnknownSync(ShellFrame)(shell.values[0]);
    const error = {
      _tag: "OrchestrationV2GetThreadProjectionError",
      message: "Failed to get thread projection",
      cause: { name: "ProjectionStoreThreadNotFoundError" },
    };
    const subscribe = vi.fn(() => Stream.fail(error));
    const get = vi.fn(() => Effect.fail(error));
    type T3 = Effect.Success<ReturnType<typeof connectT3>>;
    const rpc: Partial<T3> = {
      subscribeServerConfig: () => Stream.never,
      "orchestration.subscribeShell": () => Stream.make(roster).pipe(Stream.concat(Stream.never)),
      "orchestration.getArchivedShellSnapshot": () =>
        Effect.succeed({ snapshotSequence: 0, threads: [] }),
      "orchestration.subscribeThread": subscribe,
      "orchestration.getThreadProjection": get as T3["orchestration.getThreadProjection"],
    };
    const stub = vi.spyOn(Rpc, "connectT3").mockReturnValueOnce(Effect.succeed(rpc as T3));
    yield* Effect.addFinalizer(() => Effect.sync(() => void stub.mockRestore()));
    const engine = yield* openEngineOnSidecar(
      {
        baseDir: "",
        receiptRoot: stateFixture(mkdtempSync(join(tmpdir(), "pe-t3-receipts-"))),
        workspaceRoot: "",
        lanes: fixtureLanes,
      },
      {
        origin: "http://127.0.0.1",
        bearer: readCredential("fixture:t3-engine.test:2", () => "fixture"),
        pid: undefined,
        environment: "fixture-env",
      },
    );
    const request = { kind: "agent-session", session: SessionRef.make("retired-chat") } as const;
    const publish = vi.fn();
    const release = observeEngine(engine, request, publish);
    yield* Effect.addFinalizer(() => Effect.sync(() => release?.()));
    yield* TestClock.adjust("3 seconds");
    expect(publish.mock.calls).toEqual([
      [
        {
          key: readingKey(request),
          kind: "snapshot",
          value: null,
        },
      ],
    ]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(subscribe).not.toHaveBeenCalled();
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
    expect(view?.snapshot("fixture-env").runs.some(({ phase }) => phase === "completed")).toBe(
      true,
    );
    expect(view?.snapshot("fixture-env").items).toEqual(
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
          threadId: view.snapshot("fixture-env").ref,
          payload: {},
        })),
    ).toBe("refetch");
  }),
);

const exec = promisify(execFile);
async function processTree(root: number) {
  // FOOTGUN: Windows reuses process ids, and ParentProcessId keeps naming a parent that exited.
  // A process known to be older than its recorded parent is a stranger whose dead parent's id was
  // reused, never part of this tree. An unknown birth time still counts.
  let pairs: { pid: number; parent: number; born?: number }[];
  if (process.platform === "win32") {
    const { stdout } = await exec(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{n='Born';e={$_.CreationDate.ToFileTimeUtc()}} | ConvertTo-Json -Compress",
      ],
      { timeout: 8_000, windowsHide: true },
    );
    const rows = Schema.decodeUnknownSync(
      Schema.Array(
        Schema.Struct({
          ProcessId: Schema.Number,
          ParentProcessId: Schema.Number,
          Born: Schema.NullOr(Schema.Number),
        }),
      ),
    )(JSON.parse(stdout));
    pairs = rows.map((row) => ({
      pid: row.ProcessId,
      parent: row.ParentProcessId,
      ...(row.Born === null ? {} : { born: row.Born }),
    }));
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
  const born = new Map(pairs.map((pair) => [pair.pid, pair.born]));
  const older = (child?: number, parent?: number) =>
    child !== undefined && parent !== undefined && child < parent;
  for (const pid of pids)
    for (const pair of pairs)
      if (pair.parent === pid && !older(pair.born, born.get(pid))) pids.add(pair.pid);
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
    engine: Effect.Success<ReturnType<typeof openEngineOnSidecar>>,
    binaryPath: string,
    sidecar: Effect.Success<ReturnType<typeof startSidecar>>,
  ) => Effect.Effect<void, unknown, import("effect/Scope").Scope>,
  options?: Partial<EngineOptions>,
  initialSettings?: object | ((workspaceRoot: string) => object),
) {
  const root = yield* Effect.tryPromise(() => mkdtemp(join(tmpdir(), "pe-t3-engine-")));
  const { binaryPath, ...provider } = yield* Effect.tryPromise(() =>
    fixtureProvider(root, "codex"),
  );
  const pids = new Set<number>();
  let origin = "";
  yield* Effect.scoped(
    Effect.gen(function* () {
      const engineOptions = {
        baseDir: join(root, "t3"),
        receiptRoot: stateTree(root).directory("t3"),
        workspaceRoot: join(root, "world"),
        ...provider,
        lanes: fixtureLanes,
        ...options,
        env: {
          ...provider.env,
          HOME: root,
          ...options?.env,
        },
      };
      if (initialSettings) {
        const userdata = join(engineOptions.baseDir, "userdata");
        yield* Effect.tryPromise(async () => {
          await mkdir(userdata, { recursive: true });
          await writeFile(
            join(userdata, "settings.json"),
            JSON.stringify({
              ...(typeof initialSettings === "function"
                ? initialSettings(engineOptions.workspaceRoot)
                : initialSettings),
              enableProviderUpdateChecks: false,
            }),
          );
        });
      }
      const sidecar = yield* fixtureSidecar(
        engineOptions.baseDir,
        engineOptions.env,
        engineOptions.browserPolicy,
      );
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
        // On Windows a provider child can still be exiting when its parent exits.
        await expect.poll(() => [...pids].filter(running), { timeout: 5_000 }).toEqual([]);
        if (origin)
          await expect(fetch(origin, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
      }),
    ),
  );
});

effectTest(
  "the pinned sidecar confirms a missing chat through the transcript reading",
  () =>
    isolatedEngine((engine) =>
      Effect.gen(function* () {
        const result = yield* Deferred.make<unknown>();
        const release = observeEngine(
          engine,
          { kind: "agent-session", session: SessionRef.make("retired-chat") },
          (frame) => Deferred.doneUnsafe(result, Effect.succeed(frame)),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => release?.()));
        expect(yield* Deferred.await(result)).toMatchObject({ kind: "snapshot", value: null });
      }),
    ),
  30_000,
);

effectTest(
  "the pinned sidecar projects managed Codex and preserves untouched environment secrets",
  () => {
    const frames: string[] = [];
    const launchArgument = "private-launch-fixture-marker";
    return isolatedEngine(
      (engine) =>
        Effect.gen(function* () {
          const root = yield* Effect.tryPromise(() => mkdtemp(join(tmpdir(), "pe-managed-codex-")));
          yield* engine.settings.updateSettings({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: fixtureModel.instanceId,
              instance: {
                driver: "codex",
                config: { setupMode: "managed", homePath: root, launchArgs: launchArgument },
              },
            },
          });
          const door = yield* makeAgentSettingsDoor(engine.settings, () => engine.providers);
          const codex = yield* door.read().pipe(
            Effect.map((snapshot) =>
              snapshot.providers?.find(({ id }) => id === fixtureChoice.lane),
            ),
            Effect.repeat({
              until: (row) => row?.home === root,
              schedule: Schedule.spaced("250 millis"),
            }),
            Effect.timeout("20 seconds"),
          );
          expect(codex).toMatchObject({ home: root, canInstall: false, canSignIn: true });
          expect(codex?.installation?.phase).toBeDefined();
          expect(codex?.signIn?.phase).toBeDefined();
          const token = "isolated-fixture-secret-value";
          const write = yield* door.act({
            kind: "set-environment",
            instanceId: fixtureChoice.lane,
            name: "PE_TEST_TOKEN",
            value: token,
            secret: true,
          });
          expect(JSON.stringify(write)).not.toContain(token);
          yield* door.act({
            kind: "name-provider",
            instanceId: fixtureChoice.lane,
            name: "Isolated Codex",
          });
          const after = yield* door.read();
          expect(after.providers?.find(({ id }) => id === fixtureChoice.lane)).toMatchObject({
            displayName: "Isolated Codex",
            environment: [{ name: "PE_TEST_TOKEN", secret: true }],
          });
          expect(JSON.stringify(after)).not.toContain(token);
          expect(after.providers?.map(({ driver }) => driver)).toEqual(["codex", "claudeAgent"]);
          expect(frames.some((line) => line.includes('"launchArgs":"[redacted]"'))).toBe(true);
          expect(frames.some((line) => line.includes(launchArgument) || line.includes(token))).toBe(
            false,
          );
          for (const line of frames) JSON.parse(line);
        }),
      { recordFrame: (line) => void frames.push(line) },
    );
  },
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
const activeAttempt = (engine: SessionEngine, run: RunRef) =>
  waitView(
    engine,
    run.thread,
    ({ delivery }) =>
      delivery.busy && delivery.run.turn === run.turn && delivery.attempt !== undefined,
  ).pipe(
    Effect.map(({ delivery }) => {
      if (!delivery.busy || !delivery.attempt) throw Error("No observed attempt");
      return { run: delivery.run, attempt: delivery.attempt };
    }),
  );

effectTest(
  "pinned send observes quota after its caller leaves before the command reply",
  () =>
    TestClock.withLive(
      isolatedEngine((engine, binaryPath, sidecar) =>
        Effect.gen(function* () {
          yield* activateFixture(engine, binaryPath);
          const root = yield* sendFixture(engine, "Caller interruption");
          yield* settledFixture(engine, root);
          const session = root.thread;
          const rpc = yield* connectT3(sidecar);
          const dispatch = rpc["orchestration.dispatchCommand"];
          const subscribe = rpc["orchestration.subscribeThread"];
          const accepted = yield* Deferred.make<void>();
          const reply = yield* Deferred.make<void>();
          const ended = yield* Deferred.make<void>();
          let subscriptions = 0;
          const wrapped = vi.spyOn(Rpc, "connectT3").mockReturnValueOnce(
            Effect.succeed({
              ...rpc,
              "orchestration.dispatchCommand": (command) =>
                Effect.gen(function* () {
                  const result = yield* dispatch(command);
                  yield* Deferred.succeed(accepted, undefined);
                  yield* Deferred.await(reply);
                  return result;
                }),
              "orchestration.subscribeThread": (input) => {
                subscriptions++;
                return subscribe(input).pipe(Stream.ensuring(Deferred.succeed(ended, undefined)));
              },
            }),
          );
          const peer = yield* openEngineOnSidecar(
            {
              baseDir: join(dirname(binaryPath), "t3"),
              receiptRoot: stateTree(dirname(binaryPath)).directory("t3"),
              workspaceRoot: join(dirname(binaryPath), "world"),
              lanes: fixtureLanes,
            },
            sidecar,
          ).pipe(Effect.ensuring(Effect.sync(() => wrapped.mockRestore())));
          yield* waitForFixtureLane(peer, fixtureChoice.lane);
          const draft = {
            session,
            delivery: { kind: "send" as const },
            draftRevision: "interrupted-caller",
            text: "fixture-quota",
            attachments: [],
            context: {},
          };
          const blocked = yield* Deferred.make<void>();
          const unobserve = peer.observeLanes((catalog) => {
            if (
              !("error" in catalog) &&
              catalog.lanes.some(
                ({ id, state }) =>
                  id === fixtureChoice.lane &&
                  state.is === "needs" &&
                  state.why === "quota-exhausted",
              )
            )
              Deferred.doneUnsafe(blocked, Effect.void);
          });
          yield* Effect.addFinalizer(() => Effect.sync(unobserve));
          const caller = yield* peer.handle.send(draft).pipe(Effect.forkScoped);
          yield* Deferred.await(accepted).pipe(Effect.timeout("15 seconds"));
          yield* Fiber.interrupt(caller);
          expect(yield* peer.handle.send(draft)).toMatchObject({ ok: false, refusal: "refused" });
          yield* Effect.tryPromise(() =>
            writeFile(join(dirname(binaryPath), "quota-fixture-release"), ""),
          );
          yield* Deferred.await(blocked).pipe(Effect.timeout("10 seconds"));
          yield* Deferred.await(ended);
          expect(subscriptions).toBe(1);
          const state = () => rpc["orchestration.getThreadProjection"]({ threadId: session });
          const failed = (yield* state()).runs.at(-1);
          expect(failed?.status).toBe("failed");

          yield* Deferred.succeed(reply, undefined);
          const replay = yield* Effect.gen(function* () {
            const outcome = yield* peer.handle.send(draft);
            if (!outcome.ok) return yield* Effect.fail(outcome);
            return outcome;
          }).pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("100 millis") }));
          expect(replay).toEqual({
            ok: true,
            value: { session, run: { thread: session, turn: failed?.id } },
          });
          expect((yield* state()).runs.at(-1)?.ordinal).toBe(failed?.ordinal);
          expect(subscriptions).toBe(1);
        }),
      ),
    ),
  100_000,
);

effectTest(
  "pinned send rechecks after receipt rename and watches even when finalization fails",
  () =>
    TestClock.withLive(
      isolatedEngine((engine, binaryPath, sidecar) =>
        Effect.gen(function* () {
          yield* activateFixture(engine, binaryPath);
          const root = yield* sendFixture(engine, "Receipt ordering");
          yield* settledFixture(engine, root);
          const session = root.thread;
          const rpc = yield* connectT3(sidecar);
          const state = () => rpc["orchestration.getThreadProjection"]({ threadId: session });
          const rename = syncFiles.renameSync;
          let retire: "before" | "after" | undefined;
          let writeDenied = false;
          const fault = vi.spyOn(syncFiles, "renameSync").mockImplementation((from, to) => {
            if (String(to).includes("delivery-receipts")) {
              const entries: unknown = JSON.parse(syncFiles.readFileSync(from, "utf8"));
              const pending =
                Schema.decodeUnknownSync(
                  Schema.Array(
                    Schema.Struct({
                      accepted: Schema.Boolean,
                    }),
                  ),
                )(entries).at(-1)?.accepted === false;
              if (retire && pending) {
                const when = retire;
                retire = undefined;
                if (when === "before") engine.replaceLanes([]);
                rename(from, to);
                if (when === "after") engine.replaceLanes([]);
                return;
              } else if (!pending && !writeDenied && armed) {
                writeDenied = true;
                throw Object.assign(Error("Fixture denied receipt finalization"), {
                  code: "EIO",
                });
              }
            }
            return rename(from, to);
          });
          let armed = false;
          syncBuiltinESMExports();
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              fault.mockRestore();
              syncBuiltinESMExports();
            }),
          );
          const draft = {
            session,
            delivery: { kind: "send" as const },
            draftRevision: "retiring-setup",
            text: "Keep this draft",
            attachments: [],
            context: {},
          };
          const before = (yield* state()).runs.at(-1)?.ordinal;
          for (const when of ["before", "after"] as const) {
            retire = when;
            expect(yield* engine.handle.send(draft)).toMatchObject({
              ok: false,
              refusal: "refused",
            });
            expect(retire).toBeUndefined();
            expect((yield* state()).runs.at(-1)?.ordinal).toBe(before);
            engine.replaceLanes(fixtureLanes);
            yield* waitForFixtureLane(engine, fixtureChoice.lane);
          }
          const retry = yield* engine.handle.send(draft);
          if (!retry.ok || !retry.value.run) return yield* Effect.fail(retry);
          yield* settledFixture(engine, retry.value.run);

          armed = true;
          const quota = { ...draft, draftRevision: "receipt-eacces", text: "fixture-quota" };
          expect(yield* engine.handle.send(quota)).toMatchObject({
            ok: false,
            refusal: "unavailable",
          });
          expect(writeDenied).toBe(true);
          const accepted = (yield* state()).runs.at(-1);
          if (!accepted) return yield* Effect.fail("The fixture never accepted the quota turn");
          const blocked = yield* Deferred.make<void>();
          const release = engine.observeLanes((catalog) => {
            if (
              !("error" in catalog) &&
              catalog.lanes.some(
                ({ id, state }) =>
                  id === fixtureChoice.lane &&
                  state.is === "needs" &&
                  state.why === "quota-exhausted",
              )
            )
              Deferred.doneUnsafe(blocked, Effect.void);
          });
          yield* Effect.addFinalizer(() => Effect.sync(release));
          yield* Effect.tryPromise(() =>
            writeFile(join(dirname(binaryPath), "quota-fixture-release"), ""),
          );
          // Prove that acceptance started the watcher even before the client retries.
          yield* Deferred.await(blocked).pipe(Effect.timeout("20 seconds"));
          expect(yield* engine.handle.send(quota)).toEqual({
            ok: true,
            value: { session, run: { thread: session, turn: accepted.id } },
          });
          expect((yield* state()).runs.at(-1)?.ordinal).toBe(accepted.ordinal);
        }),
      ),
    ),
  100_000,
);

effectTest(
  "pinned delivery replays outside the transcript window and protects held messages and uploads",
  () =>
    TestClock.withLive(
      isolatedEngine((engine, binaryPath, sidecar) =>
        Effect.gen(function* () {
          yield* activateFixture(engine, binaryPath);
          const first = {
            model: fixtureChoice,
            delivery: { kind: "send" as const },
            draftRevision: "durable",
            text: "First saved draft",
            attachments: [],
            context: { viewer: { path: "/ops", title: "Before" } },
          };
          const accepted = yield* engine.handle.send(first);
          if (!accepted.ok || !accepted.value.run) return yield* Effect.fail(accepted);
          const { session } = accepted.value;
          expect(
            yield* engine.handle.send({
              ...first,
              context: { viewer: { path: "/ops", title: "After" } },
            }),
          ).toEqual(accepted);
          const enqueue = (text: string) =>
            engine.handle.send({
              session,
              delivery: { kind: "queue" },
              draftRevision: text,
              text,
              attachments: [],
              context: {},
            });
          yield* settledFixture(engine, accepted.value.run);
          for (let index = 0; index < 13; index++) {
            const run = yield* sendFixture(engine, `Follow-up ${index}`, session);
            yield* settledFixture(engine, run);
          }
          const rpc = yield* connectT3(sidecar);
          const snapshot = () => rpc["orchestration.getThreadProjection"]({ threadId: session });
          const before = yield* snapshot();
          expect(before.messages.some(({ text }) => text.includes("First saved draft"))).toBe(
            false,
          );
          expect(before.runs.at(-1)?.ordinal).toBe(14);
          const baseDir = join(dirname(binaryPath), "t3");
          const reopened = yield* openEngineOnSidecar(
            {
              baseDir,
              receiptRoot: stateTree(dirname(binaryPath)).directory("t3"),
              workspaceRoot: join(dirname(binaryPath), "world"),
              lanes: fixtureLanes,
            },
            sidecar,
          );
          expect(yield* reopened.handle.send(first)).toEqual(accepted);
          expect((yield* snapshot()).runs.at(-1)?.ordinal).toBe(14);

          const files = yield* Effect.forEach(["same.txt", "same.txt"], (name) =>
            engine.assets.stage({ name, mimeType: "text/plain", bytes: new Uint8Array([1]) }),
          );
          const attachments = files.flatMap((result) => (result.ok ? [result.value] : []));
          expect(attachments).toHaveLength(2);
          const uploads = join(baseDir, "userdata", "attachments");
          const leaves = yield* Effect.tryPromise(() => readdir(uploads));
          const removed = leaves.find((leaf) => leaf.startsWith(attachments[0]! + "."));
          if (!removed) return yield* Effect.fail("Fixture upload missing before deletion");
          yield* Effect.tryPromise(() => unlink(join(uploads, removed)));
          const withFiles = {
            session,
            delivery: { kind: "send" as const },
            draftRevision: "deleted-file",
            text: "Keep this draft",
            attachments,
            context: {},
          };
          expect(
            yield* act(engine, "agent-session.send", withFiles).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(SendOutcome)),
            ),
          ).toMatchObject({ ok: false, refusal: "missing", missingAttachments: [attachments[0]] });

          const running = yield* sendFixture(engine, "Keep running until stopped", session);
          const target = yield* activeAttempt(engine, running);
          expect((yield* enqueue("Leave this queued")).ok).toBe(true);
          expect((yield* engine.handle.cancel({ session, target })).ok).toBe(true);
          yield* waitView(engine, session, (v) => v.resumeQueue === true);
          const signedOut = join(dirname(binaryPath), "fixture-signed-out");
          const refresh = () =>
            rpc["server.refreshProviders"]({
              instanceId: fixtureModel.instanceId,
              fresh: true,
              workspaceSnapshotsOnDemand: true,
            });
          yield* Effect.tryPromise(() => writeFile(signedOut, ""));
          expect(
            (yield* refresh()).providers.find((row) => row.instanceId === fixtureModel.instanceId)
              ?.auth?.status,
          ).toBe("unknown");
          const waitForBlockedSetup = (cause?: string) =>
            Effect.gen(function* () {
              const selected = yield* Deferred.make<void>();
              const release = engine.observeLanes((catalog) => {
                if (
                  !("error" in catalog) &&
                  catalog.lanes.some(
                    ({ id, state }) =>
                      id === fixtureChoice.lane &&
                      state.is === "needs" &&
                      (cause === undefined || state.why === cause),
                  )
                )
                  Deferred.doneUnsafe(selected, Effect.void);
              });
              yield* Deferred.await(selected).pipe(
                Effect.timeout("15 seconds"),
                Effect.ensuring(Effect.sync(release)),
              );
            });
          yield* waitForBlockedSetup();
          const rejected = yield* engine.handle.organize({ session, act: { kind: "resumeQueue" } });
          expect(rejected).toMatchObject({ ok: false, refusal: "refused" });
          expect((yield* engine.readSession(session)).queued).toMatchObject([
            { text: "Leave this queued", held: true },
          ]);
          yield* Effect.tryPromise(() => unlink(signedOut));
          yield* refresh();
          yield* waitForFixtureLane(engine, fixtureChoice.lane);
          expect(
            (yield* engine.handle.organize({ session, act: { kind: "resumeQueue" } })).ok,
          ).toBe(true);
          yield* waitView(
            engine,
            session,
            (v) =>
              !v.delivery.busy &&
              !v.queued.length &&
              v.items.some((item) => item.kind === "user" && item.text === "Leave this queued"),
          );
          const quota = yield* sendFixture(engine, "fixture-quota", session);
          yield* activeAttempt(engine, quota);
          expect((yield* enqueue("Send this after quota recovery")).ok).toBe(true);
          yield* Effect.tryPromise(() =>
            writeFile(join(dirname(binaryPath), "quota-fixture-release"), ""),
          );
          yield* waitView(engine, session, (v) => v.resumeQueue === true);
          yield* waitForBlockedSetup("quota-exhausted");
          expect(
            (yield* engine.handle.organize({ session, act: { kind: "resumeQueue" } })).ok,
          ).toBe(true);
          yield* waitView(
            engine,
            session,
            (v) =>
              !v.queued.length &&
              v.items.some(
                (item) => item.kind === "user" && item.text === "Send this after quota recovery",
              ),
          );
        }),
      ),
    ),
  160_000,
);

effectTest(
  "the pinned engine delivers an interrupt that reaches it after completion as a new turn",
  () =>
    TestClock.withLive(
      isolatedEngine((engine, binaryPath, sidecar) =>
        Effect.gen(function* () {
          yield* activateFixture(engine, binaryPath);
          const root = yield* sendFixture(engine, "Keep running until released");
          yield* waitView(engine, root.thread, (v) =>
            v.runs.some(({ ref, phase }) => ref.turn === root.turn && phase === "running"),
          );
          const target = yield* activeAttempt(engine, root);
          const rpc = yield* connectT3(sidecar);
          const release = join(dirname(binaryPath), "send-fixture-release");
          let reached = yield* Deferred.make<void>();
          let continueAct = yield* Deferred.make<void>();
          const dispatch = rpc["orchestration.dispatchCommand"];
          const wrapped = vi.spyOn(Rpc, "connectT3").mockReturnValueOnce(
            Effect.succeed({
              ...rpc,
              "orchestration.dispatchCommand": (command) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(reached, undefined);
                  yield* Deferred.await(continueAct);
                  return yield* dispatch(command);
                }),
            }),
          );
          const peer = yield* openEngineOnSidecar(
            {
              baseDir: join(dirname(binaryPath), "t3"),
              receiptRoot: stateTree(dirname(binaryPath)).directory("t3"),
              workspaceRoot: join(dirname(binaryPath), "world"),
              lanes: fixtureLanes,
            },
            sidecar,
          ).pipe(Effect.ensuring(Effect.sync(() => wrapped.mockRestore())));
          yield* waitForFixtureLane(peer, fixtureChoice.lane);
          const replacement = {
            session: root.thread,
            draftRevision: "late-restart",
            text: "Send after natural completion",
            attachments: [],
            context: {},
            delivery: { kind: "interrupt" as const, ...target },
          };
          const pending = yield* peer.handle.send(replacement).pipe(Effect.forkScoped);
          yield* Deferred.await(reached).pipe(
            Effect.raceFirst(
              Fiber.join(pending).pipe(
                Effect.flatMap((outcome) =>
                  Effect.fail({
                    probe: "interrupt did not reach dispatch",
                    outcome,
                  }),
                ),
              ),
            ),
            Effect.timeout("15 seconds"),
          );
          expect(
            yield* peer.handle.send({ ...replacement, draftRevision: "competing" }),
          ).toMatchObject({
            ok: false,
            refusal: "refused",
          });
          expect(yield* peer.handle.cancel({ session: root.thread, target })).toMatchObject({
            ok: false,
            refusal: "refused",
          });
          yield* Effect.tryPromise(() => writeFile(release, ""));
          yield* waitView(engine, root.thread, (v) => !v.delivery.busy);
          yield* Deferred.succeed(continueAct, undefined);
          const result = yield* Fiber.join(pending);
          expect(result).toMatchObject({ ok: true, value: { run: { turn: expect.any(String) } } });
          if (!result.ok || !result.value.run) return yield* Effect.fail(result);
          expect(result.value.run.turn).not.toBe(root.turn);
          const settled = yield* settledFixture(engine, result.value.run);
          expect(settled.runs.map(({ phase }) => phase)).toEqual(["completed", "completed"]);
          expect(settled.items.filter(({ kind }) => kind === "user")).toHaveLength(2);

          // A second host process would also lose its in-memory table of staged uploads.
          const files = yield* Effect.forEach(["first.txt", "second.txt"], (name) =>
            engine.assets.stage({ name, mimeType: "text/plain", bytes: new Uint8Array([1]) }),
          );
          const attachments = files.flatMap((file) => (file.ok ? [file.value] : []));
          expect(attachments).toHaveLength(2);
          const draft = {
            ...replacement,
            text: "Keep the draft",
            draftRevision: "lost-assets",
            delivery: { kind: "send" as const },
            attachments,
          };
          expect(
            yield* act(peer, "agent-session.send", draft).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(SendOutcome)),
            ),
          ).toMatchObject({ ok: false, refusal: "missing", missingAttachments: attachments });
          const withoutFiles = yield* peer.handle.send({ ...draft, attachments: [] });
          if (!withoutFiles.ok || !withoutFiles.value.run) return yield* Effect.fail(withoutFiles);
          yield* settledFixture(engine, withoutFiles.value.run);
          const changedText = yield* peer.handle.send({
            ...draft,
            text: "Edited under the same revision",
            attachments: [],
          });
          if (!changedText.ok || !changedText.value.run) return yield* Effect.fail(changedText);
          expect(changedText.value.run.turn).not.toBe(withoutFiles.value.run.turn);
          expect((yield* settledFixture(engine, changedText.value.run)).items).toContainEqual(
            expect.objectContaining({ kind: "user", text: "Edited under the same revision" }),
          );

          reached = yield* Deferred.make<void>();
          continueAct = yield* Deferred.make<void>();
          yield* Effect.tryPromise(() => unlink(release));
          const stopping = yield* sendFixture(
            engine,
            "Keep running until released for Stop",
            root.thread,
          );
          const stopTarget = yield* activeAttempt(engine, stopping);
          const stop = yield* peer.handle
            .cancel({ session: root.thread, target: stopTarget })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(reached).pipe(
            Effect.raceFirst(
              Fiber.join(stop).pipe(
                Effect.flatMap((outcome) =>
                  Effect.fail({
                    probe: "Stop did not reach dispatch",
                    outcome,
                  }),
                ),
              ),
            ),
            Effect.timeout("15 seconds"),
          );
          yield* Effect.tryPromise(() => writeFile(release, ""));
          yield* settledFixture(engine, stopping);
          yield* Deferred.succeed(continueAct, undefined);
          expect(yield* Fiber.join(stop)).toMatchObject({ ok: false, refusal: "refused" });
          expect((yield* engine.readSession(root.thread)).runs.at(-1)?.phase).toBe("completed");

          yield* engine.settings.updateSettings({
            patch: { textGenerationModelSelection: fixtureModel },
          });
          const compact = yield* sendFixture(engine, "/compact");
          expect((yield* settledFixture(engine, compact)).title).toBe("/compact");
          yield* sendFixture(engine, "Ordinary follow-up", compact.thread);
          yield* waitView(engine, compact.thread, (v) => v.title === "Duct sizing summary");
        }),
      ),
    ),
  120_000,
);
effectTest(
  "production repairs partial gateway writes, fences delegation, and drains private state",
  () => {
    const logs = captureLogs();
    return TestClock.withLive(
      Effect.gen(function* () {
        const root = yield* Effect.tryPromise(() => mkdtemp(join(tmpdir(), "pe-lanes-")));
        const { binaryPath, env } = yield* Effect.tryPromise(() => fixtureProvider(root, "codex"));
        const machine = stateTree(stateRoot("dev", root, root));
        const fs = yield* FileSystem.FileSystem;
        const historyRoot = join(machine.state, "t3", "provider-identities");
        yield* fs.makeDirectory(historyRoot, { recursive: true });
        const incompatible = `pea-${"1".repeat(60)}`;
        const compatible = `pea-${"2".repeat(60)}`;
        const oversized = `pea-${"3".repeat(60)}`;
        const incompatibleBytes = JSON.stringify({ id: incompatible, driver: "codex" });
        yield* fs.writeFileString(join(historyRoot, incompatible), incompatibleBytes);
        // A valid identity followed by JSON whitespace would load without the size check.
        yield* fs.writeFileString(
          join(historyRoot, oversized),
          JSON.stringify({
            id: oversized,
            engine: "codex",
            pays: "firm-key",
            via: { kind: "direct" },
          }) + " ".repeat(4 * 1024 * 1024),
        );
        yield* fs.writeFileString(
          join(historyRoot, compatible),
          JSON.stringify({
            id: compatible,
            engine: "codex",
            pays: "gateway-key",
            via: { kind: "gateway", name: "https://history-fixture.test/private-fixture-path" },
          }),
        );
        if (process.platform === "win32") {
          const launcherHome = join(root, "node_modules", "@anthropic-ai", "claude-code", "bin");
          yield* fs.makeDirectory(launcherHome, { recursive: true });
          yield* Effect.tryPromise(() => fixtureProvider(launcherHome, "claude"));
          yield* fs.writeFileString(
            join(root, "claude.cmd"),
            '@echo off\r\n"%~dp0node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
          );
          vi.stubEnv("USERPROFILE", fixtureHome(root));
          vi.stubEnv("HOME", root);
          yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
        }
        const system = process.env.SystemRoot ?? "C:/Windows";
        const path = vi
          .spyOn(EnginePath, "engineDiscovery")
          .mockReturnValue(
            EnginePath.registryPath(
              { Path: [join(system, "System32"), system].join(delimiter) },
              { Path: "%FRESH_NPM%", FRESH_NPM: root },
              {},
            ).pipe(Effect.map((value) => value ?? root)),
          );
        const directoryRead = yield* Deferred.make<void>();
        let stallDirectoryRead = false;
        const fixtureFs = {
          ...fs,
          readDirectory: (path: string, options?: { recursive?: boolean }) =>
            stallDirectoryRead && path === join(machine.state, "t3", "lane-state")
              ? Deferred.succeed(directoryRead, undefined).pipe(Effect.andThen(Effect.never))
              : fs.readDirectory(path, options),
        } satisfies FileSystem.FileSystem;
        const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex");
        const firmCredential = crypto.randomUUID();
        const firstCredential = crypto.randomUUID();
        const secondCredential = crypto.randomUUID();
        const partial = "https://half-applied.test";
        const seed = yield* openKeyFingerprint(machine);
        const orphan = laneRoute(
          "codex",
          { gateway: partial, credential: "subscription" },
          seed.gatewaySetup("codex", "subscription", partial),
        );
        const secondPartial = laneRoute(
          "codex",
          { gateway: partial, credential: "gateway-key" },
          seed.gatewaySetup("codex", "gateway-key", partial),
        );
        let failSecondWrite = true;
        let unreadableFirmKey = false;
        const machineState = vi.spyOn(Ownership, "hostState").mockReturnValue(machine);
        const firmHome = vi
          .spyOn(ProductPaths, "firmHome")
          .mockReturnValue({ root, looked: [root] });
        const firmKey = vi
          .spyOn(SharedKeys, "sharedKeysAsync")
          .mockImplementation(async () =>
            unreadableFirmKey
              ? { refused: "keys-unreadable" }
              : { keys: { "openai.api-key": firmCredential } },
          );
        let sidecar: Effect.Success<ReturnType<typeof startSidecar>> | undefined;
        const open = vi.spyOn(Engine, "openEngine").mockImplementation((options) =>
          Effect.gen(function* () {
            expect(options.retiredLanes).toEqual([
              expect.objectContaining({
                id: compatible,
                via: { kind: "gateway", name: "https://history-fixture.test" },
              }),
            ]);
            expect(
              yield* fs.readFileString(join(historyRoot, incompatible)).pipe(Effect.orDie),
            ).toBe(incompatibleBytes);
            const started = yield* fixtureSidecar(
              options.baseDir,
              { ...options.env, ...env },
              options.browserPolicy,
            );
            sidecar = started;
            const rpc = yield* connectT3(started);
            yield* rpc.settings
              .updateSettings({
                patch: {},
                providerInstanceMutation: {
                  operation: "upsert",
                  instanceId: "unmanaged-codex",
                  instance: {
                    driver: "codex",
                    enabled: true,
                    config: { binaryPath, setupMode: "existing" },
                  },
                },
              })
              .pipe(Effect.orDie);
            const engine = yield* openEngineOnSidecar(options, started);
            return {
              ...engine,
              settings: {
                ...engine.settings,
                updateSettings: (input) => {
                  const mutation = input.providerInstanceMutation;
                  if (failSecondWrite && mutation?.instanceId === secondPartial.instanceId) {
                    failSecondWrite = false;
                    return new T3SettingsFailure({ operation: "update" });
                  }
                  return engine.settings.updateSettings(input);
                },
              },
            };
          }),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            open.mockRestore();
            firmKey.mockRestore();
            firmHome.mockRestore();
            path.mockRestore();
            machineState.mockRestore();
          }),
        );
        const gateway = "https://lane-fixture.test/team-a";
        const readGateway = vi.fn((address: string) =>
          Effect.succeed({
            gateway: address,
            models: [
              { id: fixtureModel.model, endpoints: ["/v1/responses"], requiresClientAuth: false },
              { id: "fixture-alternate", endpoints: ["/v1/responses"], requiresClientAuth: true },
            ],
          }),
        );
        const engine = yield* openHostEngine("http://127.0.0.1", readGateway).pipe(
          Effect.provideService(FileSystem.FileSystem, fixtureFs),
        );
        expect(readGateway).not.toHaveBeenCalled();
        if (!sidecar || !engine.pid) throw Error("Missing fixture sidecar");
        const pid = engine.pid;
        const rpc = yield* connectT3(sidecar);
        const door = yield* makeAgentSettingsDoor(engine.settings, () => engine.providers);
        if (process.platform === "win32") {
          yield* door.act({ kind: "check-again", instanceId: fixtureLanes[1].instanceId });
          expect(engine.providers.engineInstallation("claude").state).toBe("installed");
          expect(
            (yield* door.read()).providers?.find(({ id }) => id === fixtureLanes[1].instanceId),
          ).toMatchObject({ installed: true, canInstall: false });
        }
        const settings = Schema.decodeUnknownSync(
          Schema.Struct({ providerInstances: Schema.Record(Schema.String, Schema.JsonObject) }),
        );
        const partialWrite = yield* door
          .act({ kind: "field", path: ["inferenceGateway"], value: partial })
          .pipe(Effect.flip);
        expect(partialWrite).toMatchObject({ _tag: "GatewaySaveDeadline", committed: true });
        expect(
          settings(yield* rpc.settings.getSettings()).providerInstances[orphan.instanceId]?.enabled,
        ).toBe(true);
        yield* door.act({ kind: "field", path: ["inferenceGateway"], value: "" });
        yield* engine.reconcile();
        expect
          .soft(
            Object.hasOwn(
              settings(yield* rpc.settings.getSettings()).providerInstances,
              orphan.instanceId,
            ),
          )
          .toBe(false);
        const lanes = (check: (catalog: Lanes) => boolean) =>
          Effect.scoped(
            Effect.gen(function* () {
              const ready = yield* Deferred.make<Lanes>();
              const stop = engine.observeLanes((catalog) => {
                if (!("error" in catalog) && check(catalog))
                  Deferred.doneUnsafe(ready, Effect.succeed(catalog));
              });
              yield* Effect.addFinalizer(() => Effect.sync(stop));
              return yield* Deferred.await(ready).pipe(Effect.timeout("35 seconds"));
            }),
          );
        const ready = (lane: Lane) => lane.state.is === "ready";
        const initial = yield* lanes(
          (catalog) =>
            catalog.lanes.some((lane) => lane.id === fixtureChoice.lane && ready(lane)) &&
            catalog.lanes.some(
              (lane) => lane.engine === "codex" && lane.pays === "firm-key" && ready(lane),
            ),
        );
        const firm = initial.lanes.find(
          (lane) => lane.engine === "codex" && lane.pays === "firm-key",
        )!;
        const firmChoice = { lane: firm.id, model: fixtureModel.model };
        const firmPrivateState = join(machine.state, "t3", "lane-state", firm.id);
        unreadableFirmKey = true;
        yield* engine.reconcile();
        const unreadable = yield* lanes(({ lanes }) =>
          lanes.some(
            ({ id, state }) =>
              id === firm.id && state.is === "needs" && state.why === "firm-key-unreadable",
          ),
        );
        expect(
          unreadable.lanes
            .filter(({ engine, pays }) => engine === "codex" && pays === "firm-key")
            .map(({ id }) => id),
        ).toEqual([firm.id]);
        expect(
          settings(yield* rpc.settings.getSettings()).providerInstances[firm.id],
        ).toBeDefined();
        expect(yield* fs.exists(firmPrivateState)).toBe(true);
        unreadableFirmKey = false;
        yield* door.act({ kind: "check-again", instanceId: firm.id });
        yield* lanes(({ lanes }) => lanes.some((lane) => lane.id === firm.id && ready(lane)));
        const personal = initial.lanes.find(
          (lane) => lane.engine === "codex" && lane.pays === "personal-key",
        )!;
        expect(personal.state).toEqual({ is: "needs", why: "key-missing" });
        yield* Effect.gen(function* () {
          stallDirectoryRead = true;
          const saving = yield* door
            .act({ kind: "field", path: ["inferenceGateway"], value: "direct" })
            .pipe(Effect.flip, Effect.forkScoped);
          yield* Deferred.await(directoryRead);
          const edit = door.act({
            kind: "enable-provider",
            instanceId: fixtureChoice.lane,
            enabled: true,
          });
          const waiting = yield* edit.pipe(Effect.flip, Effect.forkScoped);
          yield* TestClock.adjust("10 seconds");
          expect(yield* Fiber.join(waiting)).toMatchObject({
            _tag: "SettingsWriteTimeout",
            stage: "waiting",
          });
          yield* TestClock.adjust("35 seconds");
          expect(yield* Fiber.join(saving)).toMatchObject({
            _tag: "GatewaySaveDeadline",
            committed: true,
          });
          stallDirectoryRead = false;
          expect(yield* edit).toBeDefined();
          expect((yield* door.read()).values.inferenceGateway).toBe("direct");
        }).pipe(Effect.provide(TestClock.layer()));

        const draft = (text: string) => ({
          draftRevision: crypto.randomUUID(),
          delivery: { kind: "send" as const },
          text,
          attachments: [],
          context: {},
        });
        const start = (text: string, model: LaneChoice) =>
          engine.handle
            .send({ ...draft(text), model })
            .pipe(
              Effect.flatMap((sent) => (sent.ok ? Effect.succeed(sent.value) : Effect.fail(sent))),
            );
        const completed = (session: SessionRef) =>
          waitView(engine, session, (view) => view.runs.at(-1)?.phase === "completed");
        const readEvidence = (view: SessionView) => {
          const answer = view.items.findLast((item) => item.kind === "assistant");
          if (answer?.kind !== "assistant") throw Error("Fixture did not answer");
          return JSON.parse(answer.text);
        };
        const [subscription, firmChat] = yield* Effect.all(
          [start("lane-evidence", fixtureChoice), start("lane-evidence", firmChoice)],
          { concurrency: 2 },
        );
        const [subView, firmView] = yield* Effect.all(
          [completed(subscription.session), completed(firmChat.session)],
          { concurrency: 2 },
        );
        const subEvidence = readEvidence(subView);
        const firmEvidence = readEvidence(firmView);
        expect(subEvidence).toMatchObject({ key: null, anthropicKey: null, anthropicToken: null });
        expect(subEvidence.args).not.toContain("model_providers.pea");
        expect(firmEvidence).toMatchObject({
          key: fingerprint(firmCredential),
          anthropicToken: null,
        });
        expect(firmEvidence.args).toContain("features.apps=false");
        expect(firmEvidence.args).toContain("https://api.openai.com/v1");
        expect(subEvidence.home).toBe(firmEvidence.home);
        expect(subEvidence.sqlite).toBeTypeOf("string");
        expect(firmEvidence.sqlite).toBeTypeOf("string");
        expect(subEvidence.sqlite).not.toBe(firmEvidence.sqlite);
        expect(DateTime.isLessThan(subView.runs[0]!.startedAt!, firmView.runs[0]!.endedAt!)).toBe(
          true,
        );
        expect(DateTime.isLessThan(firmView.runs[0]!.startedAt!, subView.runs[0]!.endedAt!)).toBe(
          true,
        );

        expect(yield* engine.handle.setModel(fixtureChoice)).toMatchObject({ ok: true });
        const keep = yield* engine.handle.send({
          ...draft("Keep running subscription"),
          session: subscription.session,
        });
        if (!keep.ok || !keep.value.run) throw Error("Subscription turn did not start");
        yield* waitView(engine, subscription.session, (v) => v.runs.at(-1)?.phase === "running");
        yield* door.act({ kind: "field", path: ["inferenceGateway"], value: gateway });
        const withGateway = yield* lanes(
          (catalog) =>
            catalog.lanes.filter((lane) => lane.via.kind === "gateway" && ready(lane)).length === 2,
        );
        expect(withGateway.default).toEqual(fixtureChoice);
        expect(engine.pid).toBe(pid);
        expect(running(pid)).toBe(true);
        const subscriptionTarget = yield* activeAttempt(engine, keep.value.run);
        expect((yield* engine.readSession(subscription.session)).delivery).toEqual({
          busy: true,
          ...subscriptionTarget,
        });
        const routed = withGateway.lanes.find((lane) => lane.pays === "gateway-key")!;
        const gatewayChoice = { lane: routed.id, model: fixtureModel.model };
        const gatewayAnswer = yield* start("lane-evidence", gatewayChoice);
        const routeEvidence = readEvidence(yield* completed(gatewayAnswer.session));
        expect(routeEvidence).toMatchObject({
          key: null,
          anthropicToken: null,
          home: subEvidence.home,
        });
        expect(routeEvidence.args).toContain(`${gateway}/v1`);
        expect(routeEvidence.sqlite).not.toBe(subEvidence.sqlite);
        expect(routeEvidence.sqlite).not.toBe(firmEvidence.sqlite);
        const activeGateway = yield* start("Keep running gateway", gatewayChoice);
        if (!activeGateway.run) throw Error("Gateway turn did not start");
        yield* waitView(engine, activeGateway.session, (v) => v.runs.at(-1)?.phase === "running");
        const gatewayTarget = yield* activeAttempt(engine, activeGateway.run);

        yield* door.act({ kind: "field", path: ["inferenceGateway"], value: "" });
        expect(
          (yield* lanes((catalog) => catalog.lanes.every((lane) => lane.via.kind === "direct")))
            .default,
        ).toEqual(fixtureChoice);
        expect((yield* engine.readSession(subscription.session)).delivery).toEqual({
          busy: true,
          ...subscriptionTarget,
        });
        expect((yield* engine.readSession(activeGateway.session)).delivery).toEqual({
          busy: true,
          ...gatewayTarget,
        });
        expect(settings(yield* rpc.settings.getSettings()).providerInstances).toHaveProperty(
          routed.id,
        );
        expect
          .soft(
            yield* engine.handle.send({ ...draft("Try again"), session: gatewayAnswer.session }),
          )
          .toEqual({
            ok: false,
            refusal: "refused",
            detail: "This chat's setup is no longer available. Choose a setup for a new chat.",
          });
        const retired = yield* engine.readSession(gatewayAnswer.session);
        expect(retired.items.length).toBeGreaterThan(0);
        expect.soft(retired.model.lane).toMatchObject({
          kind: "retired",
          id: routed.id,
          engine: "codex",
          pays: "gateway-key",
          via: routed.via,
        });
        const exists = (path: string) =>
          Effect.promise(() =>
            access(path).then(
              () => true,
              () => false,
            ),
          );
        expect(yield* exists(routeEvidence.sqlite)).toBe(true);
        yield* engine.handle.cancel({
          session: activeGateway.session,
          target: gatewayTarget,
        });
        yield* waitView(engine, activeGateway.session, (v) => !v.delivery.busy);
        yield* engine.reconcile();
        expect(settings(yield* rpc.settings.getSettings()).providerInstances).not.toHaveProperty(
          routed.id,
        );
        expect.soft(yield* exists(routeEvidence.sqlite)).toBe(false);
        expect(yield* exists(subEvidence.home)).toBe(true);

        yield* engine.handle.cancel({
          session: subscription.session,
          target: subscriptionTarget,
        });
        yield* waitView(engine, subscription.session, (v) => !v.delivery.busy);
        expect(yield* engine.handle.setModel(firmChoice)).toMatchObject({ ok: true });
        expect((yield* lanes((catalog) => catalog.default?.lane === firm.id)).default).toEqual(
          firmChoice,
        );
        expect
          .soft((yield* engine.readSession(subscription.session)).model.lane)
          .toMatchObject({ kind: "live", id: fixtureChoice.lane });
        expect(
          yield* engine.handle.setModel({
            session: subscription.session,
            model: "fixture-alternate",
          }),
        ).toMatchObject({ ok: true, value: { lane: fixtureChoice.lane } });
        expect(
          yield* Effect.flip(
            act(engine, "agent-session.set-model", {
              session: subscription.session,
              ...firmChoice,
            }),
          ),
        ).toMatchObject({ status: 400 });
        expect(
          yield* engine.handle.send({ ...draft("lane-evidence"), session: subscription.session }),
        ).toMatchObject({ ok: true });
        expect(readEvidence(yield* completed(subscription.session))).toMatchObject({ key: null });

        const delegate = yield* start("delegate-evidence", fixtureChoice);
        const parent = yield* waitView(engine, delegate.session, (v) =>
          v.items.some((item) => item.kind === "assistant"),
        );
        const delegation = readEvidence(parent);
        expect(delegation.refused.isError).toBe(true);
        expect(delegation.accepted.isError).not.toBe(true);
        const child = delegation.accepted.structuredContent.childThreadId;
        expect(
          (yield* rpc["orchestration.getThreadProjection"]({ threadId: child })).thread
            .modelSelection.instanceId,
        ).toBe(fixtureChoice.lane);
        expect(
          settings(yield* rpc.settings.getSettings()).providerInstances["unmanaged-codex"]?.enabled,
        ).toBe(false);
        const fallback = yield* start(`delegate-evidence ${orphan.instanceId}`, fixtureChoice);
        yield* waitView(engine, fallback.session, (v) => v.runs.at(-1)?.phase === "running");
        const shell = yield* rpc["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
        if (shell._tag !== "Some" || shell.value.kind !== "snapshot")
          throw Error("Fixture project was not reported");
        const projectId = shell.value.snapshot.projects[0]?.id;
        if (!projectId) throw Error("Fixture project was not found");
        const setParentEnabled = (enabled: boolean) =>
          rpc.settings.updateSettings({
            patch: {
              projectSettingsOverrides: {
                [projectId]: {
                  providerInstances: {
                    [fixtureChoice.lane]: { enabled },
                  },
                },
              },
            },
          });
        yield* setParentEnabled(false);
        yield* Effect.tryPromise(() => writeFile(join(root, "delegate-fixture-release"), ""));
        const fallbackEvidence = readEvidence(yield* completed(fallback.session));
        expect(fallbackEvidence.refused.isError).toBe(true);
        expect(fallbackEvidence.accepted.isError).not.toBe(true);
        const fallbackChild = fallbackEvidence.accepted.structuredContent.childThreadId;
        expect(
          (yield* rpc["orchestration.getThreadProjection"]({ threadId: fallbackChild })).thread
            .modelSelection.instanceId,
        ).toBe(firm.id);
        yield* setParentEnabled(true);

        const replaceKey = (instanceId: LaneId, value: string) =>
          door.act({
            kind: "set-environment",
            instanceId,
            name: "OPENAI_API_KEY",
            value,
            secret: true,
          });
        const readyPersonal = (previous: LaneId) =>
          lanes((catalog) =>
            catalog.lanes.some(
              (lane) =>
                lane.engine === "codex" &&
                lane.pays === "personal-key" &&
                lane.id !== previous &&
                ready(lane),
            ),
          ).pipe(
            Effect.map(
              ({ lanes }) =>
                lanes.find((lane) => lane.engine === "codex" && lane.pays === "personal-key")!,
            ),
          );
        expect((yield* replaceKey(personal.id, "a").pipe(Effect.exit))._tag).toBe("Failure");
        yield* replaceKey(personal.id, firstCredential);
        const firstKey = yield* readyPersonal(personal.id);
        const personalChat = yield* start("lane-evidence", {
          lane: firstKey.id,
          model: fixtureModel.model,
        });
        expect(readEvidence(yield* completed(personalChat.session))).toMatchObject({
          key: fingerprint(firstCredential),
        });
        const followUp = yield* engine.handle.send({
          ...draft("lane-evidence"),
          session: personalChat.session,
        });
        expect(followUp).toMatchObject({ ok: true, value: { session: personalChat.session } });
        yield* waitView(
          engine,
          personalChat.session,
          (view) => view.runs.length === 2 && view.runs.at(-1)?.phase === "completed",
        );
        const settingsBeforeReplacement = yield* door.read();
        const fingerprintOf = (id: LaneId) =>
          settingsBeforeReplacement.providers?.find((row) => row.id === id)?.keyFingerprint;
        const firstFingerprint = fingerprintOf(firstKey.id);
        const firmFingerprint = fingerprintOf(firm.id);
        expect(firstFingerprint).toMatch(/^[0-9a-f]{16}$/);
        expect(firmFingerprint).toMatch(/^[0-9a-f]{16}$/);
        expect(firstFingerprint).not.toBe(fingerprint(firstCredential).slice(0, 16));
        yield* replaceKey(firstKey.id, secondCredential);
        const secondKey = yield* readyPersonal(firstKey.id);
        expect(
          yield* engine.handle.send({ ...draft("Try again"), session: personalChat.session }),
        ).toMatchObject({
          ok: false,
          refusal: "refused",
          detail: expect.stringContaining("Start a new chat"),
        });
        const replacement = yield* start("lane-evidence", {
          lane: secondKey.id,
          model: fixtureModel.model,
        });
        expect(readEvidence(yield* completed(replacement.session))).toMatchObject({
          key: fingerprint(secondCredential),
        });
        expect((yield* engine.readSession(personalChat.session)).runs).toHaveLength(2);
        const receipt = join(machine.state, "secrets", "inference-codex-personal-key.json");
        const recorded = yield* Effect.tryPromise(() => readFile(receipt, "utf8"));
        const currentFingerprint = () =>
          door
            .read()
            .pipe(
              Effect.map(
                (state) => state.providers?.find((row) => row.id === secondKey.id)?.keyFingerprint,
              ),
            );
        yield* Effect.tryPromise(() => unlink(receipt));
        expect(yield* currentFingerprint()).toBe("unknown");
        yield* Effect.tryPromise(() =>
          writeFile(receipt, JSON.stringify({ ...JSON.parse(recorded), seedId: "old-seed" })),
        );
        expect(yield* currentFingerprint()).toBe("unknown");
        yield* Effect.tryPromise(() => writeFile(receipt, recorded));
        expect(yield* currentFingerprint()).toMatch(/^[0-9a-f]{16}$/);
        const replacementView = yield* completed(replacement.session);
        const { sqlite } = readEvidence(replacementView);
        const swapped = crypto.randomUUID();
        const setFixtureKey = (sensitive: boolean) =>
          rpc.settings.updateSettings({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: secondKey.id,
              instance: {
                driver: "codex",
                enabled: true,
                config: settingsConfig,
                environment: [
                  { name: "CODEX_SQLITE_HOME", value: sqlite },
                  { name: "OPENAI_API_KEY", value: swapped, sensitive },
                ],
              },
            },
          });
        const savedInstances = settings(yield* rpc.settings.getSettings()).providerInstances;
        const settingsConfig = savedInstances[secondKey.id]?.config;
        yield* setFixtureKey(true);
        const secretSlot = join(
          machine.state,
          "t3",
          "userdata",
          "secrets",
          `provider-env-${Buffer.from(secondKey.id).toString("base64url")}-${Buffer.from("OPENAI_API_KEY").toString("base64url")}.bin`,
        );
        expect(yield* Effect.tryPromise(() => readFile(secretSlot, "utf8"))).toBe(swapped);
        expect(yield* currentFingerprint()).toBe("unknown");
        // The raw T3 update bypasses the host's key-save path and its provider refresh.
        yield* engine.providers.act(
          { kind: "refresh-provider", instanceId: secondKey.id },
          "codex",
        );
        yield* lanes(({ lanes }) => lanes.some((lane) => lane.id === secondKey.id && ready(lane)));
        const swappedSend = yield* engine.handle.send({
          ...draft("lane-evidence"),
          session: replacement.session,
        });
        if (!swappedSend.ok)
          throw Error(
            `The swapped-key send was refused: ${swappedSend.refusal} (${swappedSend.detail})`,
          );
        const readSendLines = () =>
          logs.lines
            .flatMap(({ message }) => message)
            .filter(
              (line): line is string =>
                typeof line === "string" && line.startsWith('Pea {"event":"send",'),
            );
        const readSendRecords = () => readSendLines().map((line) => JSON.parse(line.slice(4)));
        const swapRecord = readSendRecords().findLast(
          (row) => row.phase === "attempt" && row.sessionId === swappedSend.value.session,
        );
        expect(swapRecord).toMatchObject({
          requested: { payer: "personal-key" },
          savedSetup: { source: "saved-settings", credential: { source: "unknown" } },
        });
        expect(readSendRecords()).toContainEqual(
          expect.objectContaining({
            phase: "outcome",
            attemptId: swapRecord.attemptId,
            outcome: "accepted",
          }),
        );
        yield* waitView(
          engine,
          swappedSend.value.session,
          (view) => view.runs.length === 2 && view.runs.at(-1)?.phase === "completed",
        );
        yield* setFixtureKey(false);
        expect(
          settings(yield* rpc.settings.getSettings()).providerInstances[secondKey.id]?.environment,
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "OPENAI_API_KEY", value: swapped }),
          ]),
        );
        const masked = (yield* door.read()).providers?.find((row) => row.id === secondKey.id);
        expect(masked?.environment).toContainEqual({ name: "OPENAI_API_KEY", secret: true });
        expect(masked?.keyFingerprint).toBe("unknown");
        expect(JSON.stringify(masked)).not.toContain(swapped);
        const sendLines = readSendLines();
        expect(readSendRecords()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              sessionId: firmChat.session,
              requested: expect.objectContaining({ payer: "firm-key" }),
              savedSetup: expect.objectContaining({
                source: "saved-settings",
                credential: {
                  source: "host-configured",
                  kind: "OPENAI_API_KEY",
                  fingerprint: firmFingerprint,
                },
              }),
            }),
            expect.objectContaining({
              sessionId: personalChat.session,
              requested: expect.objectContaining({ payer: "personal-key" }),
              savedSetup: expect.objectContaining({
                credential: {
                  source: "host-configured",
                  kind: "OPENAI_API_KEY",
                  fingerprint: firstFingerprint,
                },
              }),
            }),
            expect.objectContaining({
              sessionId: subscription.session,
              requested: expect.objectContaining({ payer: "subscription" }),
              savedSetup: expect.objectContaining({
                credential: { source: "unknown" },
                destination: { source: "unknown" },
              }),
            }),
            expect.objectContaining({
              sessionId: gatewayAnswer.session,
              requested: expect.objectContaining({ engine: "codex", routeKind: "gateway" }),
              savedSetup: expect.objectContaining({
                destination: {
                  source: "host-configured",
                  kind: "gateway",
                  payer: "gateway-decides",
                  host: "lane-fixture.test",
                },
              }),
            }),
          ]),
        );
        expect(sendLines.join("\n")).not.toContain(firmCredential);
        expect(sendLines.join("\n")).not.toContain(firstCredential);
        expect(sendLines.join("\n")).not.toContain(swapped);
        expect(sendLines.join("\n")).not.toContain("/team-a");
        yield* door.act({ kind: "field", path: ["inferenceGateway"], value: gateway });
        const beforeUnreadable = yield* lanes((catalog) =>
          catalog.lanes.some((lane) => lane.id === routed.id && ready(lane)),
        );
        const seedPath = join(machine.state, "secrets", "inference.json");
        const backup = `${seedPath}.fixture-backup`;
        yield* fs.rename(seedPath, backup);
        yield* fs.makeDirectory(seedPath);
        yield* engine.reconcile();
        const heldIds = beforeUnreadable.lanes
          .filter((lane) => lane.pays === "firm-key" || lane.via.kind === "gateway")
          .map(({ id }) => id);
        const blocked = yield* lanes((catalog) =>
          heldIds.every((id) =>
            catalog.lanes.some(
              (lane) =>
                lane.id === id &&
                lane.state.is === "needs" &&
                lane.state.why === "saved-secret-unreadable",
            ),
          ),
        );
        expect(
          blocked.lanes
            .filter(({ id }) => heldIds.includes(id))
            .map(({ id }) => id)
            .sort(),
        ).toEqual(heldIds.sort());
        expect(settings(yield* rpc.settings.getSettings()).providerInstances).toHaveProperty(
          routed.id,
        );
        yield* fs.rename(seedPath, `${seedPath}.fixture-unreadable`);
        yield* fs.rename(backup, seedPath);
        yield* door.act({ kind: "check-again", instanceId: routed.id });
        yield* lanes((catalog) =>
          catalog.lanes.some((lane) => lane.id === routed.id && ready(lane)),
        );
        yield* setFixtureKey(true);
        yield* fs.rename(secretSlot, `${secretSlot}.fixture-backup`);
        yield* engine.reconcile();
        yield* lanes(({ lanes }) =>
          lanes.some(
            (lane) =>
              lane.id === secondKey.id &&
              lane.state.is === "needs" &&
              lane.state.why === "saved-key-unreadable",
          ),
        );
        const savedPersonal = settings(yield* rpc.settings.getSettings()).providerInstances[
          secondKey.id
        ];
        expect(savedPersonal?.environment).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "OPENAI_API_KEY", valueRedacted: true }),
          ]),
        );
        yield* fs.rename(`${secretSlot}.fixture-backup`, secretSlot);
        const proof = process.env.PE_TEST_PAYER_RECEIPTS;
        if (proof)
          yield* Effect.tryPromise(async () => {
            await writeFile(proof, sendLines.join("\n"));
            await writeFile(
              `${proof}.settings.json`,
              JSON.stringify({ firmFingerprint, firstFingerprint }),
            );
          });
      }).pipe(
        Effect.provide(RunRegistry.layer),
        Effect.provide(NodeServices.layer),
        Effect.provide(logs.layer),
      ),
    );
  },
  240_000,
);

const versionProbePath = (command: ChildProcess.StandardCommand) =>
  command.args[0] === "--version"
    ? command.command
    : command.args[0] === "--run-job" && typeof command.args[1] === "string"
      ? command.args[1]
      : undefined;

windowsTest(
  "one fixture Claude install and removal refresh all enabled Claude setups",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const actual = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({
          directory: process.env.PE_TEST_HOME_ROOT,
          prefix: "pe-claude-refresh-",
        });
        const installHome = join(root, "installed");
        yield* fs.makeDirectory(installHome);
        const earlier = join(root, "earlier");
        const outside = join(root, "outside");
        const link = join(root, "junction");
        yield* fs.makeDirectory(earlier);
        yield* fs.makeDirectory(outside);
        yield* fs.writeFileString(join(earlier, "claude.exe"), "MZ");
        let searchPath = [link, earlier].join(delimiter);
        const path = vi
          .spyOn(EnginePath, "engineDiscovery")
          .mockImplementation(() => Effect.succeed(searchPath));
        const machine = stateTree(stateRoot("dev", root, root));
        const ownership = vi.spyOn(Ownership, "hostState").mockReturnValue(machine);
        yield* seedFixtureT3(join(machine.state, "t3"));
        const firm = vi.spyOn(ProductPaths, "firmHome").mockReturnValue({ root, looked: [root] });
        const key = vi
          .spyOn(SharedKeys, "sharedKeysAsync")
          .mockResolvedValue({ keys: { "anthropic.api-key": "fixture-firm-only" } });
        vi.stubEnv("HOME", root);
        vi.stubEnv("USERPROFILE", fixtureHome(root));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            path.mockRestore();
            ownership.mockRestore();
            firm.mockRestore();
            key.mockRestore();
            vi.unstubAllEnvs();
          }),
        );
        let installs = 0;
        let installExit = 2;
        let installerLocation = outside;
        let junctionProbeStarted = false;
        let junctionStats = 0;
        let removeDuringProbe = true;
        const originalStat = filesystem.stat;
        const stat = vi.spyOn(filesystem, "stat").mockImplementation(async (...args) => {
          if (
            removeDuringProbe &&
            junctionProbeStarted &&
            args[0] === join(link, "claude.exe") &&
            ++junctionStats === 2
          )
            await filesystem.rmdir(link);
          return originalStat(...args);
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => stat.mockRestore()));
        const probes: Effect.Effect<unknown, unknown>[] = [];
        const fakeInstaller = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag === "StandardCommand" && versionProbePath(command)) {
              const child = yield* actual.spawn(command);
              if (versionProbePath(command) === join(link, "claude.exe"))
                junctionProbeStarted = true;
              probes.push(child.exitCode);
              return child;
            }
            installs++;
            if (installExit === 0 && installerLocation !== link) {
              yield* Effect.promise(() => fixtureProvider(installerLocation, "claude"));
              if (installerLocation === installHome)
                searchPath = [earlier, installHome].join(delimiter);
            }
            return yield* actual.spawn(
              ChildProcess.make(process.execPath, ["-e", `process.exit(${installExit})`]),
            );
          }),
        );
        const engine = yield* openHostEngine("http://127.0.0.1", (gateway) =>
          Effect.succeed({
            gateway,
            models: [
              { id: "fixture-claude", endpoints: ["/v1/messages"], requiresClientAuth: false },
              { id: "fixture-claude-sub", endpoints: ["/v1/messages"], requiresClientAuth: true },
            ],
          }),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeInstaller));
        const door = yield* makeAgentSettingsDoor(engine.settings, () => engine.providers);
        const direct = fixtureLanes[1].instanceId;
        const snapshot = (test: (rows: readonly Lane[]) => boolean) =>
          Effect.scoped(
            Effect.gen(function* () {
              const read = yield* Deferred.make<readonly Lane[]>();
              const off = engine.observeLanes((catalog) => {
                if ("error" in catalog) return;
                const rows = catalog.lanes.filter(
                  (lane) => lane.engine === "claude" && lane.pays !== "personal-key",
                );
                if (test(rows)) Deferred.doneUnsafe(read, Effect.succeed(rows));
              });
              yield* Effect.addFinalizer(() => Effect.sync(off));
              return yield* Deferred.await(read).pipe(Effect.timeout("35 seconds"));
            }),
          );
        const missing = (rows: readonly Lane[]) =>
          rows.length === 4 &&
          rows.every(({ state }) => state.is === "needs" && state.why === "not-installed");
        yield* door.act({
          kind: "field",
          path: ["inferenceGateway"],
          value: "https://fixture.test",
        });
        yield* snapshot(missing);
        const chosen = join(root, "chosen", "claude.exe");
        yield* door.act({ kind: "field", instanceId: direct, path: ["binaryPath"], value: chosen });
        const installation = () =>
          engine.providers.installation(direct).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("100 millis"),
              until: (state) => state?.phase === "succeeded" || state?.phase === "failed",
            }),
            Effect.timeout("35 seconds"),
          );
        yield* door.act({ kind: "install", instanceId: direct });
        expect((yield* installation())?.phase).toBe("failed");
        expect((yield* door.read()).providers).toContainEqual(
          expect.objectContaining({
            id: direct,
            binaryPath: chosen,
            installed: false,
            canInstall: true,
          }),
        );
        installExit = 0;
        yield* door.act({ kind: "install", instanceId: direct });
        expect.soft(yield* installation()).toMatchObject({
          phase: "failed",
          message: expect.stringContaining(earlier),
        });
        const setup = engine.settings.getSettings().pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Struct({
                providerInstances: Schema.Record(Schema.String, Schema.JsonObject),
              }),
            ),
          ),
          Effect.map(({ providerInstances }) => providerInstances[direct]),
        );
        const before = yield* setup;
        installerLocation = link;
        searchPath = link;
        yield* Effect.tryPromise(() => filesystem.symlink(outside, link, "junction"));
        yield* door.act({ kind: "install", instanceId: direct });
        expect((yield* installation())?.phase).toBe("failed");
        expect.soft(yield* setup).toEqual(before);

        installerLocation = installHome;
        searchPath = earlier;
        yield* door.act({ kind: "install", instanceId: direct });
        expect((yield* installation())?.phase).toBe("succeeded");
        expect((yield* door.read()).providers).toContainEqual(
          expect.objectContaining({
            id: direct,
            binaryPath: null,
            installed: true,
            canInstall: false,
          }),
        );
        const rows = yield* snapshot(
          (rows) =>
            rows.length === 4 &&
            rows.every(
              ({ state }) =>
                state.is !== "checking" && (state.is !== "needs" || state.why !== "not-installed"),
            ) &&
            rows.some(
              ({ id, state }) =>
                id === direct && state.is === "needs" && state.why === "not-signed-in",
            ),
        );
        expect(installs).toBe(4);
        const settingsRows = (yield* door.read()).providers?.filter(({ id }) =>
          rows.some((row) => row.id === id),
        );
        expect(settingsRows).toHaveLength(4);
        expect(settingsRows?.every((row) => row.installed && !row.canInstall)).toBe(true);
        yield* Effect.all(probes);
        // T3 launches its own probes outside the host's spawner. A probe that already exited
        // leaves an empty process list, and only this fixture's executable can hold the rename.
        const waitForFixtureProbes = [
          "$ErrorActionPreference = 'Stop';",
          "[System.Diagnostics.Process]::GetProcessesByName('claude')",
          "| Where-Object Path -eq $env:PE_TEST_EXECUTABLE",
          "| ForEach-Object { if (-not $_.WaitForExit(15000)) { throw 'Fixture probe did not exit' } }",
        ].join(" ");
        yield* Effect.tryPromise(() =>
          exec(
            join(
              process.env.SystemRoot ?? "C:/Windows",
              "System32",
              "WindowsPowerShell",
              "v1.0",
              "powershell.exe",
            ),
            ["-NoProfile", "-NonInteractive", "-Command", waitForFixtureProbes],
            {
              env: { ...process.env, PE_TEST_EXECUTABLE: join(installHome, "claude.exe") },
              windowsHide: true,
              timeout: 20_000,
            },
          ),
        );
        yield* fs.rename(installHome, join(root, "removed"));
        yield* engine.reconcile();
        yield* snapshot(missing);
        removeDuringProbe = false;
        const chooseMissing = () =>
          door.act({ kind: "field", instanceId: direct, path: ["binaryPath"], value: chosen });
        const written = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const update = engine.settings.updateSettings;
        const lostReply = yield* Deferred.make<void>();
        let phase: "pause" | "remove" | "lost" | undefined = "pause";
        let installWrites = 0;
        const updates = vi.spyOn(engine.settings, "updateSettings").mockImplementation((input) => {
          const mutation = input.providerInstanceMutation;
          const batch = input.patch.providerInstances;
          const config = mutation?.operation === "upsert" ? mutation.instance.config : batch;
          if (!JSON.stringify(config ?? {}).includes("junction")) return update(input);
          if (phase === "lost") {
            installWrites++;
            const noReply = Deferred.succeed(lostReply, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () => new T3SettingsFailure({ operation: "update" }),
              }),
            );
            if (batch) return update(input).pipe(Effect.andThen(noReply));
            if (installWrites === 2) return noReply;
            return update(input);
          }
          if (!batch && mutation?.instanceId !== direct) return update(input);
          const action = phase;
          phase = undefined;
          return update(input).pipe(
            Effect.tap(() => {
              if (action === "pause")
                return Deferred.succeed(written, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                );
              if (action === "remove") return Effect.promise(() => filesystem.rmdir(link));
              return Effect.void;
            }),
          );
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => updates.mockRestore()));
        installerLocation = link;
        searchPath = link;
        yield* Effect.tryPromise(() => filesystem.symlink(outside, link, "junction"));
        yield* chooseMissing();
        const installing = yield* door.act({ kind: "install", instanceId: direct });
        const operationId = installing.providers?.find(({ id }) => id === direct)?.installation
          ?.operationId;
        if (!operationId) throw Error("Claude did not start its fixture install");
        yield* Deferred.await(written).pipe(Effect.timeout("10 seconds"));
        const cancel = yield* door
          .act({ kind: "cancel-install", operationId, instanceId: direct })
          .pipe(Effect.forkScoped);
        yield* Effect.sleep("200 millis");
        yield* Deferred.succeed(resume, undefined);
        expect.soft((yield* Fiber.join(cancel)).providers).toContainEqual(
          expect.objectContaining({
            id: direct,
            binaryPath: null,
            installed: true,
            canInstall: false,
            installation: expect.objectContaining({ phase: "succeeded" }),
          }),
        );
        expect
          .soft(yield* setup)
          .toMatchObject({ config: { binaryPath: join(link, "claude.exe") } });
        expect
          .soft(
            JSON.parse(yield* fs.readFileString(join(machine.state, "agent-programs.json"))).claude,
          )
          .toEqual({ source: "discovered", path: join(link, "claude.exe") });

        yield* chooseMissing();
        phase = "remove";
        yield* door.act({ kind: "install", instanceId: direct });
        expect.soft(yield* installation()).toMatchObject({ phase: "succeeded" });
        expect
          .soft(yield* setup)
          .toMatchObject({ config: { binaryPath: join(link, "claude.exe") } });
        expect.soft((yield* door.read()).providers).toContainEqual(
          expect.objectContaining({
            id: direct,
            installed: false,
            canInstall: true,
          }),
        );
        yield* chooseMissing();
        yield* Effect.tryPromise(() => filesystem.symlink(outside, link, "junction"));
        // A field Pe does not own (T3's accent color) must survive the install's provider-map write.
        yield* update({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: direct,
            instance: { ...(yield* setup), driver: "claudeAgent", accentColor: "#123456" },
          },
        });
        phase = "lost";
        const pending = yield* door.act({ kind: "install", instanceId: direct });
        const pendingId = pending.providers?.find(({ id }) => id === direct)?.installation
          ?.operationId;
        if (!pendingId) throw Error("Claude did not start its lost-reply fixture install");
        yield* Deferred.await(lostReply).pipe(Effect.timeout("10 seconds"));
        const cancelled = yield* door.act({
          kind: "cancel-install",
          operationId: pendingId,
          instanceId: direct,
        });
        expect(installWrites).toBe(1);
        expect(cancelled.providers).toContainEqual(
          expect.objectContaining({
            id: direct,
            binaryPath: null,
            installed: true,
            installation: expect.objectContaining({ phase: "succeeded" }),
          }),
        );
        const saved = yield* engine.settings.getSettings().pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Struct({
                providerInstances: Schema.Record(Schema.String, Schema.JsonObject),
              }),
            ),
          ),
        );
        for (const { id } of rows)
          expect(saved.providerInstances[id]).toMatchObject({
            config: { binaryPath: join(link, "claude.exe") },
          });
        expect(saved.providerInstances[direct]).toMatchObject({ accentColor: "#123456" });
        expect(
          JSON.parse(yield* fs.readFileString(join(machine.state, "agent-programs.json"))).claude,
        ).toEqual({ source: "discovered", path: join(link, "claude.exe") });
        console.info(
          "One fixture Claude install removed Install across four setups, direct needs Sign in; removal restored Install",
        );
      }).pipe(Effect.provide(RunRegistry.layer), Effect.provide(NodeServices.layer)),
    ),
  120_000,
);

windowsTest(
  "install owns its engine reading and a PATH scan leaves Settings available",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const actual = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "pe-install-owner-" });
        const machine = stateTree(stateRoot("dev", root, root));
        yield* seedFixtureT3(join(machine.state, "t3"));
        const bin = join(root, "working");
        yield* fs.makeDirectory(bin);
        let searchPath = bin;
        const discovery = vi
          .spyOn(EnginePath, "engineDiscovery")
          .mockImplementation(() => Effect.succeed(searchPath));
        const ownership = vi.spyOn(Ownership, "hostState").mockReturnValue(machine);
        const firm = vi.spyOn(ProductPaths, "firmHome").mockReturnValue({ root: null, looked: [] });
        const keys = vi.spyOn(SharedKeys, "sharedKeysAsync").mockResolvedValue({ keys: {} });
        vi.stubEnv("HOME", root);
        vi.stubEnv("USERPROFILE", fixtureHome(root));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            discovery.mockRestore();
            ownership.mockRestore();
            firm.mockRestore();
            keys.mockRestore();
            vi.unstubAllEnvs();
          }),
        );
        const installerStarted = yield* Deferred.make<void>();
        const releaseInstaller = yield* Deferred.make<void>();
        const scanStarted = yield* Deferred.make<void>();
        const workingProbed = yield* Deferred.make<void>();
        let scanning = false;
        const fake = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") throw Error("Unexpected command in fixture");
            const probe = versionProbePath(command);
            if (probe) {
              if (probe.includes("stalled-")) {
                yield* Deferred.succeed(scanStarted, undefined);
                return yield* Effect.never;
              }
              if (scanning && dirname(probe) === bin)
                yield* Deferred.succeed(workingProbed, undefined);
              return yield* actual.spawn(command);
            }
            const stage = command.options.env?.PE_CODEX_STAGE;
            if (typeof stage === "string") {
              const target = join(stage, "package", "bin");
              yield* fs.makeDirectory(target, { recursive: true });
              const provider = yield* Effect.promise(() => fixtureProvider(target, "codex"));
              yield* fs.writeFileString(provider.binaryPath + ".fixture-version", "0.175.0");
              return yield* actual.spawn(
                ChildProcess.make(process.execPath, ["-e", 'console.log("0.175.0")']),
              );
            }
            yield* Deferred.succeed(installerStarted, undefined);
            yield* Deferred.await(releaseInstaller);
            return yield* actual.spawn(
              ChildProcess.make(process.execPath, ["-e", "process.exit(2)"]),
            );
          }),
        );
        const engine = yield* openHostEngine("http://127.0.0.1", () =>
          Effect.die("Unexpected gateway read"),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake));
        const door = yield* makeAgentSettingsDoor(engine.settings, () => engine.providers);
        const [codex, claude] = fixtureLanes;
        const settled = (name: "claude" | "codex") =>
          (name === "claude"
            ? engine.providers.installation(claude.instanceId)
            : Effect.sync(() => engine.providers.codexSetup?.().installation)
          ).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("100 millis"),
              until: (state) => state?.phase === "succeeded" || state?.phase === "failed",
            }),
            Effect.timeout("15 seconds"),
          );
        yield* door.act({ kind: "install", instanceId: claude.instanceId });
        yield* Deferred.await(installerStarted).pipe(Effect.timeout("5 seconds"));
        const working = yield* Effect.promise(() => fixtureProvider(bin, "claude"));
        yield* engine.reconcile();
        yield* door.act({ kind: "install", instanceId: codex.instanceId });
        expect(yield* settled("codex")).toMatchObject({ phase: "succeeded" });
        expect.soft((yield* door.read()).providers).toContainEqual(
          expect.objectContaining({
            id: claude.instanceId,
            installed: false,
            installation: expect.objectContaining({ phase: "downloading" }),
          }),
        );
        yield* Deferred.succeed(releaseInstaller, undefined);
        expect(yield* settled("claude")).toMatchObject({ phase: "failed" });
        expect.soft(engine.providers.engineInstallation("claude").state).toBe("missing");

        const stalled = yield* Effect.forEach([1, 2, 3, 4], (index) =>
          Effect.gen(function* () {
            const directory = join(root, `stalled-${index}`);
            yield* fs.makeDirectory(directory);
            yield* fs.writeFileString(join(directory, "claude.exe"), "MZ");
            return directory;
          }),
        );
        searchPath = [...stalled, bin].join(delimiter);
        scanning = true;
        const start = yield* Clock.currentTimeMillis;
        const reconciling = yield* engine.reconcile().pipe(Effect.forkScoped);
        yield* Deferred.await(scanStarted).pipe(Effect.timeout("5 seconds"));
        // This act needs the same Settings write lock as the reconciliation commit.
        expect
          .soft(
            yield* door
              .act({ kind: "name-provider", instanceId: codex.instanceId, name: "Office Codex" })
              .pipe(
                Effect.as(true),
                Effect.timeoutOrElse({
                  duration: "2 seconds",
                  orElse: () => Effect.succeed(false),
                }),
              ),
          )
          .toBe(true);
        expect
          .soft(
            yield* Deferred.await(workingProbed).pipe(
              Effect.as(true),
              Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(false) }),
            ),
          )
          .toBe(true);
        yield* Fiber.join(reconciling).pipe(Effect.timeout("8 seconds"));
        const scanMs = (yield* Clock.currentTimeMillis) - start;
        expect(scanMs).toBeLessThan(9_000);
        expect((yield* door.read()).providers).toContainEqual(
          expect.objectContaining({
            id: claude.instanceId,
            installed: true,
            canInstall: false,
            installation: expect.objectContaining({ phase: "failed" }),
          }),
        );
        expect(yield* engine.settings.getSettings()).toMatchObject({
          providerInstances: {
            [claude.instanceId]: { config: { binaryPath: working.binaryPath } },
            [codex.instanceId]: { displayName: "Office Codex" },
          },
        });
        console.info("Working Claude discovered after failed installer; four stalled candidates", {
          scanMs,
        });
      }).pipe(Effect.provide(RunRegistry.layer), Effect.provide(NodeServices.layer)),
    ),
  90_000,
);

windowsTest(
  "Pe-owned Codex paths activate the new package and auth uses configured programs",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const actual = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "pe-managed-update-" });
        const machine = stateTree(stateRoot("dev", root, root));
        const managed = join(machine.state, "provider-tools", "codex");
        const build = (folder: string, name: string, version: string) =>
          Effect.tryPromise(async () => {
            await mkdir(folder, { recursive: true });
            const fixture = await fixtureProvider(folder, name);
            await writeFile(fixture.binaryPath + ".fixture-version", version);
            return fixture;
          });
        const old = yield* build(join(managed, "releases", "0.172.0", "bin"), "codex", "0.172.0");
        yield* build(join(managed, "releases", "0.179.0", "bin"), "codex", "0.178.0");
        const truncated = join(managed, "releases", "0.180.0", "bin", "codex.exe");
        yield* fs.makeDirectory(dirname(truncated), { recursive: true });
        yield* fs.writeFileString(truncated, "MZ");
        yield* fs.makeDirectory(join(managed, "releases", "0.181.0"), { recursive: true });
        const current = join(managed, "current", "bin", "codex.exe");
        yield* fs.copy(dirname(dirname(old.binaryPath)), join(managed, "current"));
        const user = yield* build(join(root, "custom codex"), "codex", "0.172.0");
        const claude = yield* build(join(root, "custom programs"), "claude", "0.172.0");
        const relocatedHome = join(root, "relocated");
        yield* fs.makeDirectory(relocatedHome);
        const fallback = [
          root,
          dirname(claude.binaryPath),
          relocatedHome,
          join(process.env.SystemRoot ?? "C:/Windows", "System32"),
        ].join(delimiter);
        const path = vi
          .spyOn(EnginePath, "engineDiscovery")
          .mockReturnValue(
            EnginePath.registryPath(
              { Path: "%BAD_DIR%", BAD_DIR: "simulated\0machine" },
              { Path: root },
              { Path: fallback },
            ).pipe(Effect.map((value) => value ?? root)),
          );
        expect(
          yield* EnginePath.registryPath({ Path: root }, { Path: root.toUpperCase() + "\\" }, {}),
        ).toBe(root);
        expect(
          yield* EnginePath.registryPath(
            { Path: root },
            { Path: "x".repeat(32_768) },
            { Path: fallback },
          ),
        ).toBe(fallback);
        const ownership = vi.spyOn(Ownership, "hostState").mockReturnValue(machine);
        const firm = vi.spyOn(ProductPaths, "firmHome").mockReturnValue({ root: null, looked: [] });
        const keys = vi.spyOn(SharedKeys, "sharedKeysAsync").mockResolvedValue({ keys: {} });
        vi.stubEnv("HOME", root);
        vi.stubEnv("USERPROFILE", fixtureHome(root));
        const [codexRoute, claudeRoute] = fixtureLanes;
        const open = vi.spyOn(Engine, "openEngine").mockImplementation((options) =>
          Effect.gen(function* () {
            expect(options.env?.PATH?.split(delimiter)).toContain(root);
            const sidecar = yield* fixtureSidecar(
              options.baseDir,
              { ...options.env, ...old.env },
              options.browserPolicy,
            );
            return yield* openEngineOnSidecar(options, sidecar);
          }),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            path.mockRestore();
            open.mockRestore();
            ownership.mockRestore();
            firm.mockRestore();
            keys.mockRestore();
            vi.unstubAllEnvs();
          }),
        );
        let release = "0.173.0";
        let installExit = 0;
        const bindingsFile = join(machine.state, "agent-programs.json");
        let bindingAtRepair: unknown;
        const commands: Pick<ChildProcess.StandardCommand, "command" | "args">[] = [];
        const fake = ChildProcessSpawner.make((cmd) =>
          Effect.gen(function* () {
            if (cmd._tag !== "StandardCommand") throw Error("Unexpected command in fixture");
            if (versionProbePath(cmd)) return yield* actual.spawn(cmd);
            const stage = cmd.options.env?.PE_CODEX_STAGE;
            if (typeof stage !== "string") {
              const child = yield* actual.spawn(cmd);
              commands.push({ command: cmd.command, args: cmd.args });
              return child;
            }
            if (release === "0.175.0")
              bindingAtRepair = JSON.parse(yield* fs.readFileString(bindingsFile)).codex;
            if (installExit)
              return yield* actual.spawn(
                ChildProcess.make(process.execPath, ["-e", `process.exit(${installExit})`]),
              );
            yield* build(join(stage, "package", "bin"), "codex", release).pipe(Effect.orDie);
            return yield* actual.spawn(
              ChildProcess.make(process.execPath, [
                "-e",
                `console.log("verifying"); console.log("${release}")`,
              ]),
            );
          }),
        );
        const engine = yield* openHostEngine("http://127.0.0.1", () =>
          Effect.die("Unexpected gateway read"),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake));
        const codex = (kind: "update-runtime" | "sign-in" | "sign-out") =>
          engine.providers.act({ kind, instanceId: codexRoute.instanceId }, "codex");
        const claudeAuth = (kind: "sign-in" | "sign-out") =>
          engine.providers.act({ kind, instanceId: claudeRoute.instanceId }, "claudeAgent");
        expect(yield* engine.settings.getSettings()).toMatchObject({
          providerInstances: {
            [codexRoute.instanceId]: { config: { binaryPath: current } },
            [claudeRoute.instanceId]: { config: { binaryPath: claude.binaryPath } },
          },
        });
        yield* engine.refreshProvider(codexRoute.instanceId);
        yield* engine.refreshProvider(claudeRoute.instanceId);
        expect(engine.providers.engineInstallation("claude").state).toBe("installed");
        expect(engine.providers.engineInstallation("codex")).toEqual({
          state: "installed",
          version: "0.172.0",
        });
        const door = yield* makeAgentSettingsDoor(engine.settings, () => engine.providers);
        const chooseBinary = (value: string) =>
          door.act({
            kind: "field",
            instanceId: codexRoute.instanceId,
            path: ["binaryPath"],
            value,
          });

        expect((yield* door.read()).providers).toContainEqual(
          expect.objectContaining({
            id: codexRoute.instanceId,
            installed: true,
            canInstall: false,
          }),
        );
        yield* codex("sign-out");
        yield* codex("sign-in");
        const installation = () => {
          const status = Effect.sync(() => engine.providers.codexSetup?.().installation);
          return status.pipe(
            Effect.repeat({
              schedule: Schedule.spaced("100 millis"),
              until: (status) => status?.phase === "succeeded" || status?.phase === "failed",
            }),
            Effect.andThen(status),
            Effect.timeout("45 seconds"),
          );
        };
        yield* codex("update-runtime");
        expect(yield* installation()).toMatchObject({
          phase: "succeeded",
          installedVersion: "0.173.0",
        });
        expect(engine.providers.engineInstallation("codex")).toEqual({
          state: "installed",
          version: "0.173.0",
        });
        yield* chooseBinary(user.binaryPath);
        yield* engine.reconcile();
        expect(yield* engine.settings.getSettings()).toMatchObject({
          providerInstances: {
            [codexRoute.instanceId]: { config: { binaryPath: user.binaryPath } },
          },
        });
        release = "0.174.0";
        yield* codex("update-runtime");
        expect(yield* installation()).toMatchObject({ phase: "failed" });
        const report = yield* engine.refreshProvider(codexRoute.instanceId);
        expect(report?.installed).toBe(true);
        expect(versionEvidence(report?.installedVersion ?? report?.version)).toBe("0.172.0");
        yield* codex("sign-out");
        yield* claudeAuth("sign-out");
        yield* codex("sign-in");
        yield* claudeAuth("sign-in");
        yield* Effect.sync(() => commands.length).pipe(
          Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: (count) => count === 6 }),
          Effect.timeout("10 seconds"),
        );
        expect(commands).toEqual(
          expect.arrayContaining([
            { command: current, args: ["logout"] },
            { command: current, args: ["login", "--device-auth"] },
            { command: user.binaryPath, args: ["logout"] },
            { command: user.binaryPath, args: ["login", "--device-auth"] },
            { command: claude.binaryPath, args: ["auth", "logout"] },
            { command: claude.binaryPath, args: ["auth", "login"] },
          ]),
        );
        const movedClaude = join(relocatedHome, "claude.EXE");
        yield* engine.refreshProvider(claudeRoute.instanceId, true);
        yield* fs.rename(claude.binaryPath, movedClaude);
        yield* engine.reconcile();
        yield* engine.refreshProvider(claudeRoute.instanceId, true);
        expect(engine.providers.engineInstallation("claude").state).toBe("installed");
        yield* claudeAuth("sign-out");
        expect(commands.at(-1)).toMatchObject({
          command: join(relocatedHome, "claude.exe"),
          args: ["auth", "logout"],
        });

        yield* chooseBinary(old.binaryPath);
        yield* engine.reconcile();
        expect(yield* engine.settings.getSettings()).toMatchObject({
          providerInstances: {
            [codexRoute.instanceId]: { config: { binaryPath: old.binaryPath } },
          },
        });
        expect(JSON.parse(yield* fs.readFileString(bindingsFile))).toMatchObject({
          codex: { source: "chosen", path: old.binaryPath },
          claude: { source: "discovered", path: join(relocatedHome, "claude.exe") },
        });
        yield* engine.refreshProvider(codexRoute.instanceId, true);
        // The fixture engine can still have the old executable open on Windows.
        yield* fs.rename(dirname(dirname(old.binaryPath)), join(root, "moved-release"));
        yield* engine.reconcile();
        expect(yield* fs.exists(current)).toBe(true);
        expect.soft(engine.providers.engineInstallation("codex")).toEqual({ state: "missing" });
        for (const kind of ["sign-in", "sign-out"] as const) {
          expect(
            yield* door.act({ kind, instanceId: codexRoute.instanceId }).pipe(Effect.flip),
          ).toMatchObject({ problem: "missing-program" });
        }
        expect.soft((yield* door.read()).providers).toContainEqual(
          expect.objectContaining({
            id: codexRoute.instanceId,
            installed: false,
            canInstall: true,
            binaryPath: old.binaryPath,
          }),
        );
        yield* engine.refreshProvider(codexRoute.instanceId, true);
        release = "0.175.0";
        yield* fs.rename(join(managed, "current"), join(root, "moved-current"));
        installExit = 2;
        yield* door.act({ kind: "install", instanceId: codexRoute.instanceId });
        expect(yield* installation()).toMatchObject({
          phase: "failed",
          message: "The Codex download failed checksum verification.",
        });
        expect((yield* door.read()).providers).toContainEqual(
          expect.objectContaining({
            id: codexRoute.instanceId,
            installed: false,
            canInstall: true,
            binaryPath: old.binaryPath,
          }),
        );
        installExit = 0;
        yield* door.act({ kind: "install", instanceId: codexRoute.instanceId });
        expect(yield* installation()).toMatchObject({
          phase: "succeeded",
          installedVersion: "0.175.0",
          message: "Codex 0.175.0 installed.",
        });
        expect(engine.providers.engineInstallation("codex")).toEqual({
          state: "installed",
          version: "0.175.0",
        });
        expect(yield* fs.readFileString(current + ".fixture-version")).toBe("0.175.0");
        expect(bindingAtRepair).toEqual({ source: "chosen", path: old.binaryPath });
        expect(JSON.parse(yield* fs.readFileString(bindingsFile))).toMatchObject({
          codex: { source: "discovered", path: current },
        });
        expect((yield* door.read()).providers).toContainEqual(
          expect.objectContaining({
            id: codexRoute.instanceId,
            installed: true,
            canInstall: false,
          }),
        );
      }).pipe(Effect.provide(RunRegistry.layer), Effect.provide(NodeServices.layer)),
    ),
  150_000,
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
          const sent = yield* act(engine, "agent-session.send", {
            draftRevision: "roster",
            delivery: { kind: "send" as const },
            model: fixtureChoice,
            text: "Summarize the duct sizing work",
            context: {},
            attachments: [],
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
          yield* roundTrip({ kind: "autoSettle", enabled: false }, (row) => !row.autoSettle);
          yield* roundTrip({ kind: "autoSettle", enabled: true }, (row) => row.autoSettle);
          yield* roundTrip({ kind: "archive" }, (row) => row.archived);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const reconnected = yield* openEngineOnSidecar(
                {
                  baseDir: "",
                  receiptRoot: stateFixture(mkdtempSync(join(tmpdir(), "pe-t3-receipts-"))),
                  workspaceRoot: "",
                  lanes: fixtureLanes,
                },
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
              delivery: { kind: "send" as const },
              text: "Start a session",
              context: {},
              attachments: [],
            };
            expect(yield* Effect.flip(act(engine, "agent-session.send", message))).toMatchObject({
              status: 400,
            });
            yield* activateFixture(engine, binaryPath);

            const ready = yield* Deferred.make<Lanes>();
            const saved = yield* Deferred.make<Lanes>();
            const decode = Schema.decodeUnknownSync(Lanes);
            const release = observeEngine(engine, { kind: "agent-lanes" }, (frame) => {
              if (frame.kind !== "snapshot") return;
              const catalog = decode(frame.value);
              if (
                catalog.lanes.some(
                  ({ engine, state }) => engine === "codex" && state.is === "ready",
                )
              )
                Deferred.doneUnsafe(ready, Effect.succeed(catalog));
              if (catalog.default) Deferred.doneUnsafe(saved, Effect.succeed(catalog));
            });
            yield* Effect.addFinalizer(() => Effect.sync(() => release?.()));
            const catalog = yield* Deferred.await(ready).pipe(Effect.timeout("30 seconds"));
            expect(catalog.default).toEqual(fixtureChoice);
            const state = catalog.lanes.find(({ engine }) => engine === "codex")?.state;
            if (state?.is !== "ready") throw Error("Missing ready Codex fixture lane");
            expect(state.models).toContainEqual(
              expect.objectContaining({
                model: fixtureModel.model,
                label: "Fixture Mini",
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
            const alternate = { lane: fixtureChoice.lane, model: "fixture-alternate" };
            expect(state.models).toContainEqual({
              model: alternate.model,
              label: "Fixture Alternate",
            });
            const decodeOutcome = Schema.decodeUnknownSync(SetModelOutcome);
            expect(
              decodeOutcome(yield* act(engine, "agent-session.set-model", fixtureChoice)),
            ).toEqual({ ok: true, value: fixtureChoice });
            expect(
              (yield* Deferred.await(saved).pipe(Effect.timeout("10 seconds"))).default,
            ).toEqual(fixtureChoice);

            const commandsReady = yield* Deferred.make<ComposerCommands>();
            const releaseCommands = observeEngine(
              engine,
              {
                kind: "agent-composer-commands",
                lane: fixtureChoice.lane,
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
              ...fixtureChoice,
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
            expect(completed.model).toMatchObject({
              ...choice,
              lane: { kind: "live", id: choice.lane },
            });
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
            const engineChange = yield* Effect.flip(
              act(engine, "agent-session.set-model", {
                session,
                instanceId: "another-instance",
                model: threadChoice.model,
              }),
            );
            expect(engineChange).toMatchObject({ status: 400 });
            expect((yield* engine.readSession(session)).model).toMatchObject({
              ...choice,
              lane: { kind: "live", id: choice.lane },
            });
            expect(
              decodeOutcome(
                yield* act(engine, "agent-session.set-model", {
                  session,
                  model: threadChoice.model,
                  options: threadChoice.options,
                }),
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
                yield* act(engine, "agent-session.set-model", { session, model: alternate.model }),
              ),
            ).toEqual({ ok: true, value: alternate });
            yield* waitView(engine, session, (view) => view.model.model === alternate.model);

            const first = yield* act(engine, "agent-session.send", {
              ...message,
              draftRevision: "another-draft",
              delivery: { kind: "send" as const },
              model: fixtureChoice,
            });
            const next = Schema.decodeUnknownSync(SendOutcome)(first);
            if (!next.ok) throw Error(JSON.stringify(next));
            expect((yield* engine.readSession(next.value.session)).model).toMatchObject({
              ...fixtureChoice,
              lane: { kind: "live", id: fixtureChoice.lane },
            });
          }),
        { defaultChoice: undefined },
      ),
    ),
  150_000,
);

const activateFixture = Effect.fn("T3Engine.activateFixture")(function* (
  engine: SessionEngine,
  binaryPath: string,
) {
  const entry = engine.providers.lanes().find(({ lane }) => lane.engine === "codex")!;
  yield* engine.settings.updateSettings({
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: entry.instanceId,
      instance: {
        driver: "codex",
        displayName: "Pea test provider",
        config: { binaryPath, setupMode: "existing", launchArgs: codexLaneArgs(entry.route) },
      },
    },
  });
  yield* waitForFixtureLane(engine, entry.instanceId);
});

effectTest(
  "pinned fresh refresh reports changed status on the config stream",
  () =>
    TestClock.withLive(
      isolatedEngine((engine, binaryPath, sidecar) =>
        Effect.gen(function* () {
          yield* activateFixture(engine, binaryPath);
          const rpc = yield* connectT3(sidecar);
          const initial = yield* Deferred.make<void>();
          const changed = yield* Deferred.make<"before reply" | "after reply">();
          let frames = 0;
          let replied = false;
          const instanceId = fixtureModel.instanceId;
          yield* rpc.subscribeServerConfig({ workspaceSnapshotsOnDemand: true }).pipe(
            Stream.runForEach((frame) =>
              Effect.sync(() => {
                if (frame.type === "snapshot") Deferred.doneUnsafe(initial, Effect.void);
                if (frame.type !== "providerStatuses") return;
                frames++;
                const auth = frame.payload.providers.find(
                  (provider) => provider.instanceId === instanceId,
                )?.auth;
                if (auth?.status === "unknown")
                  Deferred.doneUnsafe(
                    changed,
                    Effect.succeed(replied ? "after reply" : "before reply"),
                  );
              }),
            ),
            Effect.forkScoped,
          );
          yield* Deferred.await(initial).pipe(Effect.timeout("10 seconds"));
          const refresh = () =>
            rpc["server.refreshProviders"]({
              instanceId,
              fresh: true,
              workspaceSnapshotsOnDemand: true,
            });
          const before = frames;
          const unchanged = yield* refresh();
          expect(
            unchanged.providers.find((provider) => provider.instanceId === instanceId)?.auth
              ?.status,
          ).toBe("authenticated");
          const unchangedAtReply = frames;
          yield* Effect.sleep("1 second");
          const unchangedFrames = frames - before;
          const unchangedAfterReply = frames - unchangedAtReply;
          yield* Effect.tryPromise(() =>
            writeFile(join(dirname(binaryPath), "fixture-signed-out"), ""),
          );
          const response = yield* refresh();
          replied = true;
          const auth = response.providers.find(
            (provider) => provider.instanceId === instanceId,
          )?.auth;
          expect(auth?.status).toBe("unknown");
          const streamed = yield* Deferred.await(changed).pipe(Effect.timeoutOption("6 seconds"));
          console.info("Pinned refresh stream", {
            unchangedFrames,
            unchangedAfterReply,
            changedFrame: streamed._tag === "Some" ? streamed.value : "absent",
          });
          expect(streamed._tag).toBe("Some");
        }),
      ),
    ),
  60_000,
);

// Settings persist before the provider registry finishes probing the fixture.
const waitForFixtureLane = Effect.fn("T3Engine.waitForFixtureLane")(function* (
  engine: SessionEngine,
  id: LaneId,
) {
  const ready = yield* Deferred.make<void>();
  const stop = engine.observeLanes((reading) => {
    if (
      !("error" in reading) &&
      reading.lanes.some(
        ({ id: lane, state }) =>
          lane === id &&
          state.is === "ready" &&
          state.models.some(({ model }) => model === fixtureModel.model),
      )
    )
      Deferred.doneUnsafe(ready, Effect.void);
  });
  yield* Deferred.await(ready).pipe(
    Effect.timeout("35 seconds"),
    Effect.ensuring(Effect.sync(stop)),
  );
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
  const provider = yield* Effect.tryPromise(() => fixtureProvider(root, "codex"));
  const system = process.env.SystemRoot ?? "C:/Windows";
  const git = yield* Effect.tryPromise(async () => {
    const lookup = process.platform === "win32" ? join(system, "System32", "where.exe") : "which";
    const { stdout } = await promisify(execFile)(lookup, ["git"], { timeout: 5_000 });
    return dirname(stdout.trim().split(/\r?\n/)[0]!);
  });
  const path = vi
    .spyOn(EnginePath, "engineDiscovery")
    .mockReturnValue(
      Effect.succeed(EnginePath.mergePath(root, git, system, join(system, "System32"))),
    );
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
        receiptRoot: stateTree(root).directory("t3"),
        defaultChoice: fixtureChoice,
        env: {
          ...options.env,
          ...provider.env,
          PE_TEST_CODEX_PRODUCT_HOME: productHome,
        },
      };
      const sidecar = yield* fixtureSidecar(
        configured.baseDir,
        configured.env,
        configured.browserPolicy,
      );
      const engine = yield* openEngineOnSidecar(configured, sidecar);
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
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      restore.mockRestore();
      path.mockRestore();
    }),
  );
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
  yield* waitForFixtureLane(engine, fixtureChoice.lane);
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
    ...(session ? { session } : { model: fixtureChoice }),
    draftRevision: text,
    delivery: { kind: "send" as const },
    text,
    attachments: [],
    context: {},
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

effectTest(
  "local browser authority is tied to the sender and Settings clears an idle profile",
  () =>
    TestClock.withLive(
      Effect.scoped(
        Effect.gen(function* () {
          const { engine, host } = yield* hostFixture();
          const request = (path: string, body?: object, cookie?: string) =>
            Effect.tryPromise(() =>
              fetch(host.base + path, {
                method: body ? "POST" : "GET",
                headers:
                  body || cookie
                    ? {
                        "content-type": "application/json",
                        "sec-fetch-site": "same-origin",
                        referer: host.base + "/",
                        origin: host.base,
                        [HOST_RUNTIME_SERVICE_HEADER]: Ownership.hostOwnership.serviceName,
                        ...(cookie && { cookie }),
                      }
                    : {
                        accept: "text/html",
                        "sec-fetch-mode": "navigate",
                        "sec-fetch-site": "none",
                      },
                body: body ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(15_000),
              }),
            );
          const parse = (response: Response) => Effect.tryPromise(() => response.json());
          const local = mintBrowserContext({ kind: "local" }).split(";", 1)[0];
          const pairing = yield* request("/pe/share/pair", { audience: "browser" }, local);
          expect(pairing.status).toBe(200);
          const { code } = yield* parse(pairing);
          const claimed = yield* request("/pe/pair", { code, label: "Paired fixture" });
          expect(claimed.status).toBe(200);
          const paired = claimed.headers.get("set-cookie")?.split(";", 1)[0];
          expect(paired).toBeTruthy();
          const text = "fixture-browser snapshot";
          for (const [source, cookie, result] of [
            ["local", local, "Open Pea's browser first"],
            ["paired", paired, "requires a turn sent by the person at this computer"],
          ]) {
            const response = yield* request(
              "/pe/agent-sessions/send",
              {
                model: fixtureChoice,
                delivery: { kind: "send" },
                draftRevision: `browser-${source}`,
                text,
                attachments: [],
                context: {},
              },
              cookie,
            );
            expect(response.status).toBe(200);
            const sent = Schema.decodeUnknownSync(SendOutcome)(yield* parse(response));
            if (!sent.ok) throw Error(sent.detail);
            const view = yield* waitView(engine, sent.value.session, (view) =>
              view.items.some((item) => item.kind === "assistant" && item.text.includes(result!)),
            );
            expect(
              view.items.some((item) => item.kind === "assistant" && item.text.includes(result!)),
            ).toBe(true);
          }
          const profile = Ownership.hostState().directory("browser", "pea-profile").path;
          const fixture = join(profile, "fixture-profile");
          yield* Effect.tryPromise(async () => {
            await mkdir(profile, { recursive: true });
            await writeFile(fixture, "fixture data");
            await writeFile(profile + ".pe-browser.lock", "fixture lease", { flag: "wx" });
          });
          const signOut = (cookie?: string) => request("/pe/browser/sign-out", {}, cookie);
          expect((yield* signOut(paired)).status).toBe(403);
          expect(yield* parse(yield* signOut(local))).toMatchObject({
            ok: false,
            text: expect.stringContaining("Close"),
          });
          yield* Effect.tryPromise(() => access(fixture));
          yield* Effect.tryPromise(() => rm(profile + ".pe-browser.lock"));
          expect(yield* parse(yield* signOut(local))).toMatchObject({ ok: true });
          const removal = yield* Effect.result(Effect.tryPromise(() => access(profile)));
          expect(removal._tag).toBe("Failure");

          const unusedBrowserOperation = async () => {
            throw Error("Unexpected fixture browser operation");
          };
          const page: BrowserPage = {
            targetId: "fixture-tab",
            send: vi.fn().mockImplementation(async (method: string) => {
              if (method === "Page.navigate") return { frameId: "fixture-frame" };
              if (method === "Page.bringToFront") return {};
              throw Error(`Unexpected browser command ${method}`);
            }),
            sendRaw: unusedBrowserOperation,
            evaluate: unusedBrowserOperation,
            subscribe: () => () => {},
            close: unusedBrowserOperation,
            release: vi.fn(async () => {}),
          };
          const browser: BrowserSession = {
            info: {
              id: "fixture",
              custody: "owned",
              mode: "visible",
              endpoint: "fixture",
              temporaryProfile: false,
              receipt: "",
              receiptId: "fixture",
              createdAt: new Date().toISOString(),
            },
            page: vi.fn(async () => page),
            targets: vi.fn(async () => [
              {
                id: page.targetId,
                type: "page",
                title: "Fixture",
                url: "http://browser.fixture/",
              },
            ]),
            protocol: unusedBrowserOperation,
            observe: unusedBrowserOperation,
            disconnect: unusedBrowserOperation,
            sendRaw: unusedBrowserOperation,
            close: vi.fn(async () => {}),
          };
          const launch = vi
            .spyOn(BrowserLaunch, "launchContentBrowser")
            .mockResolvedValue({ browser, page });
          yield* Effect.addFinalizer(() => Effect.sync(() => launch.mockRestore()));
          const response = yield* request(
            "/pe/agent-sessions/send",
            {
              model: fixtureChoice,
              delivery: { kind: "send" },
              draftRevision: "handoff-fixture",
              text: "fixture-browser takeover",
              attachments: [],
              context: {},
            },
            local,
          );
          const sent = Schema.decodeUnknownSync(SendOutcome)(yield* parse(response));
          if (!sent.ok) throw Error(sent.detail);
          const { session: thread } = sent.value;
          const first = yield* waitView(
            engine,
            thread,
            (view) =>
              view.items.some(
                (item) => item.kind === "assistant" && item.text.includes("the person has control"),
              ) && view.runs.some((run) => run.endedAt !== undefined),
          );
          const turn = first.runs[0]?.ref.turn;
          expect(turn).toBeTruthy();
          const discover = yield* parse(
            yield* request(`/pe/browser/handoff?thread=${thread}&turn=${turn}`, undefined, local),
          );
          expect(discover.state).toBe("the person has control");
          const handoff = discover.request.handoff;
          expect(
            yield* parse(yield* request("/pe/browser/handback", { thread, handoff }, local)),
          ).toEqual({ state: "handed back" });
          yield* waitView(engine, thread, (view) =>
            view.items.some(
              (item) => item.kind === "assistant" && item.text.includes("the agent has control"),
            ),
          );
          expect(
            yield* parse(
              yield* request(
                `/pe/browser/handoff?thread=${thread}&handoff=${handoff}`,
                undefined,
                local,
              ),
            ),
          ).toMatchObject({ state: "handed back", request: { handoff } });
        }),
      ),
    ),
  120_000,
);

const legacyBrowserSettings = (workspaceRoot: string) => ({
  enableAgentBrowserAccess: true,
  projectAgentBrowserAccessOverrides: {
    [createHash("sha256")
      .update(JSON.stringify(["Pea workspace", normalize(workspaceRoot)]))
      .digest("hex")]: true,
  },
});

effectTest(
  "the pinned engine reads Pea browser policy at startup and refuses exact browser calls",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        yield* isolatedEngine(
          (engine, binaryPath) =>
            Effect.gen(function* () {
              yield* activateFixture(engine, binaryPath);
              const first = yield* sendFixture(engine, "browser-policy-evidence enabled");
              const baseline = toolReply(yield* settledFixture(engine, first), first);
              expect(JSON.parse(baseline!).results).toContainEqual(
                expect.objectContaining({ name: "t3_preview_list", refused: false }),
              );
            }),
          undefined,
          { enableAgentBrowserAccess: true },
        );
        yield* isolatedEngine(
          (engine, binaryPath) =>
            Effect.gen(function* () {
              expect(yield* checkEngineBrowserPolicy(engine.settings)).toBe(false);
              expect(yield* engine.browserPolicyLocks()).toEqual([]);
              yield* activateFixture(engine, binaryPath);
              const fresh = yield* sendFixture(engine, "browser-policy-evidence fresh");
              const freshView = yield* settledFixture(engine, fresh);
              const warm = yield* sendFixture(
                engine,
                "browser-policy-evidence resumed",
                fresh.thread,
              );
              const warmView = yield* settledFixture(engine, warm);
              for (const [run, view] of [
                [fresh, freshView],
                [warm, warmView],
              ] as const) {
                const reply = toolReply(view, run);
                const evidence = JSON.parse(reply!);
                expect(evidence.results).toMatchObject([
                  { name: "preview_open", refused: true },
                  { name: "t3_preview_list", refused: true },
                ]);
                expect(JSON.stringify(evidence.results[0].content)).toContain(
                  "browser preview tools are off",
                );
                expect(JSON.stringify(evidence.results[1].content)).toContain(
                  "PreviewAutomationUnavailableError",
                );
              }
            }),
          { browserPolicy: "disable-browser" },
          legacyBrowserSettings,
        );
      }),
    ),
  180_000,
);

effectTest("staging clears both saved browser formats when the global setting is already off", () =>
  Effect.tryPromise(async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-t3-browser-policy-"));
    const userdata = join(root, "userdata");
    const path = join(userdata, "settings.json");
    await mkdir(userdata);
    await writeFile(
      path,
      JSON.stringify({
        enableAgentBrowserAccess: false,
        projectAgentBrowserAccessOverrides: { legacy: true },
        projectSettingsOverrides: {
          current: { enableAgentBrowserAccess: true, defaultAutoPull: true },
        },
      }),
    );
    await stageDisabledEngineBrowser(root);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      enableAgentBrowserAccess: false,
      projectAgentBrowserAccessOverrides: { legacy: false },
      projectSettingsOverrides: {
        current: { enableAgentBrowserAccess: false, defaultAutoPull: true },
      },
    });
  }),
);
const firstAttemptOf = (ref: RunRef) => ({
  ...ref,
  attempt: `run-attempt:run:${encodeURIComponent(ref.turn)}:attempt:1`,
});
const workReceipt = (run: RunRef, root = run) =>
  expect.objectContaining({
    body: {
      kind: "action",
      value: expect.objectContaining({
        key: "work.start",
        state: "succeeded",
        caller: expect.objectContaining({
          kind: "pea",
          thread: run.thread,
          run: firstAttemptOf(run),
          root: firstAttemptOf(root),
        }),
      }),
    },
  });

effectTest(
  "a busy send refuses another turn and viewer context stays with the accepted message",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const a = fixtureDocumentKey("send-document-a");
        const b = fixtureDocumentKey("send-document-b");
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
        const { host, engine } = yield* hostFixture(false, inventory);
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
                delivery: { kind: "send" as const },
                text: `Keep running in ${key}`,
                ...(session ? { session } : { model: fixtureChoice }),
                attachments: [],
                context: { viewer: { path: "/space", documentKey: key } },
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
        expect(yield* send(b, session)).toMatchObject({ ok: false, refusal: "refused" });
        expect((yield* engine.readSession(session)).items).toContainEqual(
          expect.objectContaining({
            kind: "user",
            text: `Keep running in ${a}`,
            context: { viewer: { path: "/space", documentKey: a } },
          }),
        );

        expect(
          yield* engine.handle.cancel({ session, target: yield* activeAttempt(engine, run) }),
        ).toMatchObject({ ok: true });
        yield* waitView(engine, session, (view) => !view.delivery.busy);
        const evidence = yield* engine.handle.send({
          draftRevision: "viewer-evidence",
          delivery: { kind: "send" as const },
          session,
          text: "composer-evidence",
          attachments: [],
          context: { viewer: { path: "/space", documentKey: a } },
        });
        if (!evidence.ok || !evidence.value.run) return yield* Effect.fail(evidence);
        const evidenceView = yield* waitView(
          engine,
          session,
          (view) => view.runs.at(-1)?.phase === "completed",
        );
        expect(evidenceView.items).toContainEqual(
          expect.objectContaining({ kind: "user", text: "composer-evidence" }),
        );
        const reply = evidenceView.items.findLast((item) => item.kind === "assistant");
        expect(reply?.kind === "assistant" && reply.text).toContain(
          "Viewer at Send (read-only orientation",
        );
        expect(reply?.kind === "assistant" && reply.text).toContain(a);
        const second = yield* send(b, session);
        if (!second.ok || !second.value.run) return yield* Effect.fail(second);
        yield* running(second.value.run.turn);
        expect((yield* engine.readSession(session)).items).toContainEqual(
          expect.objectContaining({
            kind: "user",
            text: `Keep running in ${b}`,
            context: { viewer: { path: "/space", documentKey: b } },
          }),
        );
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
        const body = yield* Effect.tryPromise(() => response.json());
        expect(response.status, JSON.stringify(body)).toBe(200);
        const archive = threadExportSchema.parse(body);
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
            const draft = (text: string, session: SessionRef) => ({
              draftRevision: crypto.randomUUID(),
              delivery: { kind: "send" as const },
              text,
              session,
              attachments: [],
              context: {
                viewer: { path: "/ops", documentKey: timelineDocument },
              },
            });
            const staged = yield* act(engine, "agent-session.stage-asset", {
              name: "fixture.png",
              mimeType: "image/png",
              bytes:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
            }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(StageAssetOutcome)));
            if (!staged.ok) return yield* Effect.fail(staged);
            const context = {
              viewer: { path: "/ops", documentKey: timelineDocument },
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
            const gatewayChoice = {
              lane: engine.providers.lanes!().find(
                ({ route }) => route.gateway === gateway && route.credential === "gateway-key",
              )!.lane.id,
              model: fixtureModel.model,
            };
            const firstDraft = {
              model: gatewayChoice,
              draftRevision: crypto.randomUUID(),
              delivery: { kind: "send" as const },
              text: "Say PEA_FIXTURE",
              attachments: [staged.value],
              context,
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
            engine.replaceLanes(
              engine.providers.lanes().map(({ reading: _reading, ...lane }) => lane),
            );
            const replay = yield* act(engine, "agent-session.send", firstDraft).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(SendOutcome)),
            );
            expect(replay).toMatchObject({
              ok: true,
              value: { session, run: { thread: session, turn: settled.runs.at(-1)?.ref.turn } },
            });
            engine.replaceLanes(
              engine.providers.lanes().map((lane) => ({ ...lane, reading: available })),
            );
            expect(settled.items).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ kind: "user", attachments: [staged.value], context }),
                expect.objectContaining({
                  kind: "assistant",
                  text: "PEA_FIXTURE_IMAGE shell=t3",
                }),
              ]),
            );
            const nextDraft = draft("Keep running", session);
            const next = yield* engine.handle.send(nextDraft);
            expect(next).toMatchObject({ ok: true });
            const during = yield* waitView(
              engine,
              session,
              (view) => view.runs.at(-1)?.phase === "running",
            );
            const run = during.runs.at(-1)!.ref;
            expect(during.delivery).toMatchObject({ busy: true, run, attempt: expect.any(String) });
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
              target: { run: settled.runs.at(-1)!.ref, attempt: "settled-attempt" },
            });
            expect(lateStop).toMatchObject({ ok: false, refusal: "stale" });
            expect(yield* engine.handle.cancel({ session })).toMatchObject({
              ok: false,
              refusal: "stale",
            });
            expect(closed).toEqual([]);
            expect((yield* engine.readSession(session)).runs.at(-1)?.phase).toBe("running");
            expect(yield* engine.handle.send(nextDraft)).toEqual(next);
            const busy = yield* engine.handle.send({
              ...draft("Do not start this while busy", session),
              attachments: [staged.value],
            });
            expect(busy).toMatchObject({ ok: false, refusal: "refused" });
            const afterRefusal = yield* engine.readSession(session);
            expect(afterRefusal.runs.map(({ ref }) => ref)).toEqual(
              during.runs.map(({ ref }) => ref),
            );
            expect(afterRefusal.items).not.toContainEqual(
              expect.objectContaining({ text: "Do not start this while busy" }),
            );
            const queuedDraft = {
              ...draft("Hold this until the turn ends", session),
              delivery: { kind: "queue" as const },
            };
            const queued = yield* engine.handle.send(queuedDraft);
            if (!queued.ok || !queued.value.run) return yield* Effect.fail(queued);
            const queuedRun = queued.value.run;
            expect(yield* engine.handle.send(queuedDraft)).toEqual(queued);
            expect((yield* engine.readSession(session)).queued).toMatchObject([
              { run: queuedRun, text: queuedDraft.text, held: false },
            ]);
            expect(yield* engine.handle.cancel({ session, queued: queuedRun })).toEqual({
              ok: true,
              value: { stopped: [queuedRun] },
            });
            expect((yield* engine.readSession(session)).queued).toEqual([]);
            expect(
              yield* engine.handle.send({
                ...draft("Only interrupt the observed turn", session),
                delivery: { kind: "interrupt", run: settled.runs.at(-1)!.ref, attempt: "stale" },
              }),
            ).toMatchObject({ ok: false, refusal: "stale" });
            expect(closed).toEqual([]);
            expect((yield* engine.readSession(session)).delivery).toMatchObject({
              busy: true,
              run,
              attempt: expect.any(String),
            });
            const cancelled = yield* act(engine, "agent-session.cancel", {
              session,
              target: yield* activeAttempt(engine, run),
            }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(CancelOutcome)));
            expect(cancelled).toMatchObject({ ok: true, value: { stopped: [run] } });
            expect(closed).toEqual([{ ...run, attempt: expect.any(String) }]);
            const stopped = yield* waitView(engine, session, (view) => {
              const phase = view.runs.find(({ ref }) => ref.turn === run.turn)?.phase;
              return phase === "interrupted" || phase === "cancelled";
            });
            expect(stopped.runs.find(({ ref }) => ref.turn === run.turn)).toMatchObject({
              ref: run,
              phase: expect.stringMatching(/^(interrupted|cancelled)$/),
              endedAt: expect.anything(),
            });
            expect(
              projectShellTimeline(timelineDocument, [], [], [{ view: stopped }]).events,
            ).toEqual([]);
            expect(facts).toContainEqual(
              expect.objectContaining({
                kind: "run",
                ref: { ...run, attempt: expect.any(String) },
                phase: "running",
                codex: { thread: expect.any(String), turn: expect.any(String) },
              }),
            );
          }),
        {
          lanes: [{ ...fixtureGatewayLane("codex", gateway, "gateway-key"), reading: available }],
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
        const secret = readCredential(
          "fixture:t3-engine.test:4",
          () => "fixture-exchange-credential",
        );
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
                delivery: { kind: "send" as const },
                model: fixtureChoice,
                text: "Keep running root",
                attachments: [],
                context: {},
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
              const rootContext = yield* exchangeT3Context(revealCredential(secret), rootEvidence);
              const admit = (context: Secret) =>
                callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: revealCredential(context) });
              expect(admit(rootContext.context)).toHaveProperty("caller");
              const stop = yield* engine.handle
                .cancel({ session: root.thread, target: yield* activeAttempt(engine, root) })
                .pipe(Effect.forkScoped);
              yield* Deferred.await(fenced).pipe(Effect.timeout("15 seconds"));
              expect(closed).toEqual(
                [root, original].map((ref) => ({ ...ref, attempt: expect.any(String) })),
              );
              expect(
                yield* engine.handle.send({
                  session: root.thread,
                  draftRevision: "while-stop-settles",
                  delivery: { kind: "send" as const },
                  text: "Keep this draft",
                  attachments: [],
                  context: {},
                }),
              ).toMatchObject({ ok: false, refusal: "refused" });
              const later = yield* delegate("later child");
              const laterEvidence = yield* evidence(later);
              expect(admit(rootContext.context)).toMatchObject({ refusal: { code: "run.closed" } });
              for (const captured of [rootEvidence, originalEvidence, laterEvidence])
                expect(
                  yield* Effect.result(exchangeT3Context(revealCredential(secret), captured)),
                ).toMatchObject({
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
              expect(closed).toEqual(
                [root, original].map((ref) => ({ ...ref, attempt: expect.any(String) })),
              );
              const humanText = "Say PEA_FIXTURE after Stop";
              const human = yield* engine.handle.send({
                session: root.thread,
                draftRevision: "human-after-stop",
                delivery: { kind: "send" as const },
                text: humanText,
                attachments: [],
                context: {},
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

effectTest(
  "Codex credit refusal changes the host lane and blocks another turn",
  () =>
    TestClock.withLive(
      isolatedEngine((engine, binaryPath) =>
        Effect.gen(function* () {
          yield* activateFixture(engine, binaryPath);
          const blocked =
            yield* Deferred.make<
              Extract<import("@pe/agent-contracts/pea-session").Lane["state"], { is: "needs" }>
            >();
          const release = engine.observeLanes((reading) => {
            if ("error" in reading) return;
            const state = reading.lanes.find(({ id }) => id === fixtureChoice.lane)?.state;
            if (state?.is === "needs" && state.why === "quota-exhausted")
              Deferred.doneUnsafe(blocked, Effect.succeed(state));
          });
          yield* Effect.addFinalizer(() => Effect.sync(release));
          const first = yield* engine.handle.send({
            draftRevision: "credit-refusal",
            delivery: { kind: "send" as const },
            text: "fixture-refuse-credit",
            model: fixtureChoice,
            context: {},
            attachments: [],
          });
          if (!first.ok) throw new Error(first.detail);
          const view = yield* waitView(
            engine,
            first.value.session,
            (state) => state.runs.at(-1)?.phase === "failed",
          );
          expect(view.items).toContainEqual(
            expect.objectContaining({
              kind: "notice",
              text: "The engine reported a problem.",
            }),
          );
          const state = yield* Deferred.await(blocked).pipe(Effect.timeout("15 seconds"));
          expect(state.why).toBe("quota-exhausted");
          expect(
            yield* engine.handle.send({
              session: first.value.session,
              draftRevision: "blocked-credit",
              delivery: { kind: "send" as const },
              text: "Try again",
              context: {},
              attachments: [],
            }),
          ).toEqual({
            ok: false,
            refusal: "refused",
            detail: "Quota exceeded. Check your plan and billing details.",
          });
          expect((yield* engine.readSession(first.value.session)).runs).toHaveLength(1);
          const settings = yield* makeAgentSettingsDoor(engine.settings, () => engine.providers);
          yield* settings.act({ kind: "check-again", instanceId: fixtureChoice.lane });
          const next = yield* sendFixture(engine, "After check again", first.value.session);
          const recovered = yield* settledFixture(engine, next);
          expect(recovered.runs.at(-1)?.phase).toBe("completed");
          expect(toolReply(recovered, next)).toBeTruthy();
        }),
      ),
    ),
  90_000,
);

effectTest(
  "cold startup publishes checking during a hung lookup in private discovery roots",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "pe-no-codex-" });
        const state = stateTree(root);
        const machine = vi.spyOn(Ownership, "hostState").mockReturnValue(state);
        yield* seedFixtureT3(join(state.state, "t3"));
        const firm = vi.spyOn(ProductPaths, "firmHome").mockReturnValue({ root: null, looked: [] });
        let discoveryAt = 0;
        const discovery = vi.spyOn(EnginePath, "engineDiscovery").mockImplementation(() =>
          Clock.currentTimeMillis.pipe(
            Effect.tap((now) =>
              Effect.sync(() => {
                if (!discoveryAt) discoveryAt = now;
              }),
            ),
            Effect.andThen(Effect.sleep("8 seconds")),
            Effect.as(root),
          ),
        );
        vi.stubEnv("PATH", root);
        vi.stubEnv("USERPROFILE", fixtureHome(root));
        vi.stubEnv("HOME", root);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            vi.unstubAllEnvs();
            firm.mockRestore();
            machine.mockRestore();
            discovery.mockRestore();
          }),
        );
        const spawn = vi.fn(() => Effect.die("Engine startup must not use the scoped spawner"));
        const starting = yield* startHostEngine("http://127.0.0.1").pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(spawn),
          ),
        );
        const done = yield* Deferred.make<void>();
        const frames: string[] = [];
        const started = yield* Clock.currentTimeMillis;
        const decode = Schema.decodeUnknownSync(Lanes);
        const release = observeEngine(starting.engine, { kind: "agent-lanes" }, (frame) => {
          if (frame.kind === "failure") frames.push("failure");
          if (frame.kind !== "snapshot") return;
          const codex = decode(frame.value).lanes.find(({ engine }) => engine === "codex");
          if (!codex) return;
          frames.push(codex.state.is === "needs" ? codex.state.why : codex.state.is);
          if (codex.state.is === "needs") Deferred.doneUnsafe(done, Effect.void);
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => release?.()));
        expect(frames).toEqual(["checking"]);
        const firstFrameMs = (yield* Clock.currentTimeMillis) - started;
        yield* Deferred.await(done).pipe(Effect.timeout("50 seconds"));
        const lookupMs = (yield* Clock.currentTimeMillis) - discoveryAt;
        expect(frames[0]).toBe("checking");
        expect(frames.at(-1)).toBe("not-installed");
        expect(firstFrameMs).toBeLessThan(100);
        expect(lookupMs).toBeGreaterThanOrEqual(8_000);
        console.info("Cold executable lookup witness", { firstFrameMs, lookupMs, frames });
        yield* starting.providers()?.list() ?? Effect.void;
        expect(spawn).not.toHaveBeenCalled();
        expect(discovery).toHaveBeenCalledTimes(1);
      }).pipe(Effect.provide(RunRegistry.layer), Effect.provide(NodeServices.layer)),
    ),
  90_000,
);

effectTest(
  "pinned T3 preserves project settings when Pe disables unmanaged providers at startup",
  () =>
    TestClock.withLive(
      isolatedEngine(
        (engine, binaryPath) =>
          Effect.gen(function* () {
            yield* engine.settings.updateSettings({
              patch: {
                projectSettingsOverrides: {
                  affected: {
                    defaultAutoPull: true,
                    providerInstances: { office: { enabled: true }, codex: { enabled: true } },
                  },
                  untouched: {
                    defaultAutoPull: false,
                    providerInstances: { codex: { enabled: false } },
                  },
                },
              },
              providerInstanceMutation: {
                operation: "upsert",
                instanceId: "office",
                instance: { driver: "cursor", enabled: true },
              },
            });
            const updateSettings = vi.fn(engine.settings.updateSettings);
            const open = vi
              .spyOn(Engine, "openEngine")
              .mockReturnValue(
                Effect.succeed({ ...engine, settings: { ...engine.settings, updateSettings } }),
              );
            const root = yield* Effect.tryPromise(() =>
              mkdtemp(join(tmpdir(), "pe-lane-overrides-")),
            );
            const machine = vi
              .spyOn(Ownership, "hostState")
              .mockReturnValue(stateTree(stateRoot("dev", root, root)));
            const firmHome = vi
              .spyOn(ProductPaths, "firmHome")
              .mockReturnValue({ root: null, looked: [] });
            const binary = vi
              .spyOn(EnginePath, "engineDiscovery")
              .mockReturnValue(Effect.succeed(dirname(binaryPath)));
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                binary.mockRestore();
                firmHome.mockRestore();
                machine.mockRestore();
                open.mockRestore();
              }),
            );
            const start = () =>
              openHostEngine("http://127.0.0.1", () => Effect.die("Unexpected gateway read"));
            yield* start();
            expect(yield* engine.settings.getSettings()).toMatchObject({
              providerInstances: { office: { enabled: false } },
              projectSettingsOverrides: {
                affected: {
                  defaultAutoPull: true,
                  providerInstances: { office: { enabled: false }, codex: { enabled: false } },
                },
                untouched: {
                  defaultAutoPull: false,
                  providerInstances: { codex: { enabled: false } },
                },
              },
            });
            updateSettings.mockClear();
            yield* start();
            expect(updateSettings).not.toHaveBeenCalled();
          }).pipe(Effect.provide(RunRegistry.layer), Effect.provide(NodeServices.layer)),
        { browserPolicy: "disable-browser" },
      ),
    ),
  90_000,
);
