import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Deferred, Effect, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { effectTest } from "./effect-test.ts";
import {
  CancelOutcome,
  SendOutcome,
  type SessionRef,
  type SessionView,
  type RunRef,
} from "../../../packages/agent-contracts/src/pea-session.ts";
import { makeAgentSettingsDoor } from "../src/engine/agent-settings.ts";
import type { RunBindingEvent } from "../src/engine/run-binding.ts";
import { openEngine, type EngineOptions, type SessionEngine } from "../src/engine/engine.ts";
import { observeEngine, sessionDoor } from "../src/engine/host.ts";
import { ThreadView } from "../src/engine/view.ts";
import { ShellFrame, ThreadFrame } from "../src/engine/wire.ts";

// The published binary emitted these frames while driving the fixture app-server below.
const chunk = Schema.Struct({
  _tag: Schema.Literal("Chunk"),
  values: Schema.Array(Schema.Unknown),
});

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
const fixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/t3-engine/${name}`, import.meta.url));
const fixtureModel = { instanceId: "pe-fixture", model: "gpt-5.4" };
async function fixtureProvider(root: string) {
  const windows = process.platform === "win32";
  const binaryPath = join(root, windows ? "fixture-codex.exe" : "fixture-codex");
  if (windows) {
    const compiler = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "Microsoft.NET",
      "Framework64",
      "v4.0.30319",
      "csc.exe",
    );
    await exec(compiler, ["/nologo", `/out:${binaryPath}`, fixture("fixture-codex.cs")], {
      timeout: 10_000,
      windowsHide: true,
    });
  } else {
    await writeFile(
      binaryPath,
      [
        "#!/bin/sh",
        'if [ "$1" = --version ]; then echo "codex-cli 0.159.0"; exit 0; fi',
        'if [ "$1" = app-server ]; then exec "$PE_TEST_CODEX_NODE" "$PE_TEST_CODEX_SCRIPT"; fi',
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
  }
  return {
    binaryPath,
    env: {
      PE_TEST_CODEX_NODE: process.execPath,
      PE_TEST_CODEX_SCRIPT: fileURLToPath(
        new URL("./fixtures/t3-engine/fixture-codex.mjs", import.meta.url),
      ),
    },
    model: fixtureModel,
  };
}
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
  ) => Effect.Effect<void, unknown, import("effect/Scope").Scope>,
  options?: Partial<EngineOptions>,
) {
  const root = yield* Effect.tryPromise(() => mkdtemp(join(tmpdir(), "pe-t3-engine-")));
  const { binaryPath, ...provider } = yield* Effect.tryPromise(() => fixtureProvider(root));
  const pids = new Set<number>();
  let origin = "";
  yield* Effect.scoped(
    Effect.gen(function* () {
      const engine = yield* openEngine({
        baseDir: join(root, "t3"),
        workspaceRoot: join(root, "world"),
        ...provider,
        ...options,
      });
      expect(engine.pid).toBeTypeOf("number");
      origin = engine.origin;
      for (const pid of yield* Effect.tryPromise(() => processTree(engine.pid!))) pids.add(pid);
      expect(pids.size).toBeGreaterThanOrEqual(2);
      yield* run(engine, binaryPath);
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
  "pinned sidecar round-trips settings, settles and cancels fixture turns, and reaps its provider tree",
  () => {
    const facts: RunBindingEvent[] = [];
    const closed: RunRef[] = [];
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
            const send = (text: string, session?: SessionRef) =>
              act(engine, "agent-session.send", {
                draftRevision: crypto.randomUUID(),
                text,
                session,
                attachments: [],
                context: {},
                mode: "auto",
              }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(SendOutcome)));
            const first = yield* send("Say PEA_FIXTURE");
            if (!first.ok) return yield* Effect.fail(first);
            const session = first.value.session;
            const settled = yield* waitView(
              engine,
              session,
              (view) => view.runs.at(-1)?.phase === "completed",
            );
            expect(settled.items).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  kind: "assistant",
                  text: "PEA_FIXTURE",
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
            expect(closed).toEqual([]);
            expect((yield* engine.readSession(session)).runs.at(-1)?.phase).toBe("running");
            const cancelled = yield* act(engine, "agent-session.cancel", { session, run }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(CancelOutcome)),
            );
            expect(cancelled).toMatchObject({ ok: true, value: { stopped: [run] } });
            expect(closed).toEqual([run]);
            yield* waitView(engine, session, (view) => {
              const phase = view.runs.find(({ ref }) => ref.turn === run.turn)?.phase;
              return phase === "interrupted" || phase === "cancelled";
            });
            expect(facts).toContainEqual(
              expect.objectContaining({
                kind: "run",
                ref: run,
                phase: "running",
                codex: { thread: expect.any(String), turn: expect.any(String) },
              }),
            );
          }),
        {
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
                closePeRunAuthority: (ref) => {
                  closed.push(ref);
                },
              }),
            ),
        },
      ),
    );
  },
  240_000,
);
