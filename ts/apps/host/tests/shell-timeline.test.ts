import { LaneId } from "@pe/agent-contracts/pea-session";
import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { fixture } from "./host-read-graph.test-support.ts";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  bindWork,
  actionReceiptSchema,
  held,
  documentKeySchema,
  subjectCode,
  type HostLogEntry,
  workWriteSchema,
  type ShellTimeline,
  type WorkWriteAck,
} from "@pe/agent-contracts";
import { SessionRow, SessionView } from "@pe/agent-contracts/pea-session";
import { RouteWorkspace } from "@pe/runtime";
import { NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { PictureCaptureStore } from "../src/captures-route.ts";
import { HostDocumentMarks } from "../src/document-marks.ts";
import type { SessionEnginePort } from "../src/engine/background.ts";
import { ThreadView } from "../src/engine/view.ts";
import { Projection } from "../src/engine/wire.ts";
import { hostMachineFace } from "../src/machine.ts";
import { makeHostPeRoutes } from "../src/pe-services.ts";
import { createReceiptExport } from "../src/receipt-export.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { inputPort } from "../src/reads/inputs.ts";
import { effectTest } from "./effect-test.ts";
import {
  peaSessionPort,
  projectShellTimeline,
  shellTimelineLogFact,
} from "../src/reads/shell-timeline.ts";

const document = documentKeySchema.parse("model-a");
const other = documentKeySchema.parse("model-b");
const work = bindWork("findings", document);
const actor = { kind: "human", via: "local" } as const;
const patch = { op: "set", path: ["one"], value: 1 } as const;
const ack = (revision: number, kind: WorkWriteAck["kind"], key = work): WorkWriteAck => ({
  kind,
  key,
  eventScope: key.binding === "document" ? { document: key.target } : null,
  revision,
  base: revision - 1,
  at: revision,
  by: "human",
  actor,
  press: "press",
  patches: [{ ...patch, path: ["one"] }],
  inverse: [],
  undoable: true,
});

describe("shell Timeline replay", () => {
  it("keeps equal-size edits, a restore, and exact document scope", () => {
    const events = projectShellTimeline(
      document,
      [
        ack(1, "apply"),
        ack(2, "apply"),
        ack(3, "restore"),
        ack(4, "apply", bindWork("findings", other)),
      ],
      [],
    ).events;
    expect(events.map((event) => [event.kind, event.source.revision, event.actor])).toEqual([
      ["work-edit", 1, actor],
      ["work-edit", 2, actor],
      ["work-restore", 3, actor],
    ]);
  });
});

it("holds the original Work event scope after its actionable address moves", () => {
  const moved = { ...ack(1, "apply"), key: bindWork("findings", other) };
  expect(projectShellTimeline(document, [moved], []).events[0]).toMatchObject({
    scope: { document },
    target: { kind: "work", work: { target: other } },
    source: { id: expect.stringContaining(document) },
  });
  expect(projectShellTimeline(other, [moved], []).events).toEqual([]);
  expect(projectShellTimeline(document, [{ ...moved, eventScope: null }], []).events).toEqual([]);
});

it("replays the held, resumed, incomplete, and terminal receipt revisions once", () => {
  const at = "2026-11-25T00:00:00.000Z";
  const source = {
    id: "the-action",
    key: "project.synchronize",
    caller: actor,
    target: {
      kind: "document",
      key: document,
      fence: { incarnationId: "s", openId: "o", keyEpoch: 0 },
    },
    basis: null,
    input: {},
    steps: [],
    prepared: { state: "unprepared" },
    recovery: [],
    startedAt: at,
  };
  const entry = (revision: number, update: Record<string, unknown>): HostLogEntry => ({
    id: revision,
    at,
    event: {
      kind: "receipt",
      receipt: {
        schema: 1,
        id: "11111111-1111-4111-8111-111111111111",
        revision,
        at,
        stamp: null,
        join: { requestId: "22222222-2222-4222-8222-222222222222" },
        body: { kind: "action", value: actionReceiptSchema.parse({ ...source, ...update }) },
      },
    },
  });
  const log = [
    entry(1, { state: "running" }),
    entry(2, {
      state: "failed",
      error: "held",
      status: 409,
      refusal: held("synchronize", "Model", "Use Revit.", { documentKey: document, origin: null }),
    }),
    entry(3, { state: "running" }),
    entry(4, { state: "running" }),
    entry(5, { state: "incomplete", error: "recovery", status: 409, result: {} }),
    entry(6, { state: "succeeded", result: {} }),
  ];
  const savedByPerson = entry(7, {
    id: "human-save",
    key: "instances.save",
    target: { kind: "sdk-session", selection: { id: "s" } },
    state: "succeeded",
    result: {},
    steps: [
      {
        id: "native-save",
        key: "instances.save",
        kind: "native",
        transport: "sdk",
        input: {},
        state: "succeeded",
        result: { state: "ok", key: "doc.save", document: { key: document } },
      },
    ],
  });
  expect(shellTimelineLogFact(savedByPerson, document)).toBe(true);
  expect(shellTimelineLogFact(savedByPerson, other)).toBe(false);
  expect(projectShellTimeline(document, [], [savedByPerson]).events).toMatchObject([
    { kind: "run-succeeded", actor, scope: { document }, source: { id: "human-save" } },
  ]);
  const history = projectShellTimeline(document, [], log);
  expect(history.events.map(({ kind, source }) => [kind, source.revision])).toEqual([
    ["run-start", 1],
    ["run-held", 2],
    ["run-resumed", 3],
    ["run-incomplete", 5],
    ["run-succeeded", 6],
  ]);
  expect(projectShellTimeline(other, [], log).events).toEqual([]);
  expect(shellTimelineLogFact(log[0]!, other)).toBe(false);
});

it("refreshes both subscribers through the read door and replays to a new subscription", async () => {
  const host = await fixture();
  const read = async (
    subscription: string,
    generation = 0,
    key = document,
  ): Promise<ShellTimeline> => {
    const response = await host.probe({
      read: "shell.timeline",
      subscription,
      generation,
      args: { document: key },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()).value.data;
  };
  try {
    const left = "timeline-left",
      right = "timeline-right";
    expect(await read(left)).toEqual({ events: [] });
    expect(await read(right)).toEqual({ events: [] });
    host.timelineLog.append({
      kind: "document-lifecycle",
      action: "document-opened",
      document,
      next: document,
      lifetime: "lifetime",
    });
    expect(await host.publicationEvent(0, left)).toMatchObject({ state: "refresh-needed" });
    expect(await host.publicationEvent(0, right)).toMatchObject({ state: "refresh-needed" });
    const current = await read(left, 1);
    expect(current.events).toMatchObject([{ kind: "document-opened", scope: { document } }]);
    expect(await read(right, 1)).toEqual(current);
    expect(await read("timeline-reconnected")).toEqual(current);

    const subject = subjectCode({ keyKind: "workspace", key: "Model" });
    for (const [revision, text] of ["Initial observation", "Revised observation"].entries()) {
      const result = await host.workspace.write(
        work,
        work.route,
        actor,
        workWriteSchema.parse({
          patches: [
            {
              path: ["findings", "note"],
              value: {
                kind: "note",
                id: "note",
                subject,
                text,
                said: { by: "human", at: "2026-11-25T00:00:00Z" },
              },
            },
          ],
          expectedRevision: revision,
          press: `timeline-${revision}`,
        }),
      );
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
    const edit = (await host.workspace.timeline([work], "human", [])).undo;
    expect(edit).not.toBeNull();
    const restored = await host.workspace.step([work], actor, "undo", edit!.ref, async () => []);
    expect(restored.ok, JSON.stringify(restored)).toBe(true);
    expect(await host.publicationEvent(1, left)).toMatchObject({ state: "refresh-needed" });
    expect(await host.publicationEvent(1, right)).toMatchObject({ state: "refresh-needed" });
    const edited = await read(left, 2);
    expect(
      edited.events
        .filter(({ lane }) => lane === "work")
        .map(({ kind, source, actor }) => [kind, source.revision, actor]),
    ).toEqual([
      ["work-edit", 1, actor],
      ["work-edit", 2, actor],
      ["work-restore", 3, actor],
    ]);
    expect(await read(right, 2)).toEqual(edited);

    await host.workspace.applyDocumentLineage(
      [{ id: "timeline-save-as", from: document, to: other }],
      () =>
        host.timelineLog.append({
          kind: "document-lifecycle",
          action: "document-moved",
          document,
          next: other,
          lifetime: "lifetime",
        }),
    );
    const moved = await read("timeline-reconnected", 1);
    expect(moved.events.filter(({ lane }) => lane === "work")).toMatchObject([
      { scope: { document }, target: { work: { target: other } } },
      { scope: { document }, target: { work: { target: other } } },
      { scope: { document }, target: { work: { target: other } } },
    ]);
    expect(await read("timeline-other", 0, other)).toEqual({ events: [] });
  } finally {
    await host.close();
  }
});

describe("the Pea lane", () => {
  const thread = "thread-a";
  let ordinal = 0;
  const run = (turn: string, phase: string, startedAt?: string, endedAt?: string) => ({
    ref: { thread, turn },
    ordinal: ++ordinal,
    phase,
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
  });
  const view = Schema.decodeUnknownSync(SessionView)({
    ref: thread,
    title: "Balance the ducts",
    environment: "fixture-env",
    lineage: { root: thread },
    model: {
      lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" },
      model: "fixture",
    },
    delivery: { busy: true, run: { thread, turn: "open" } },
    items: [],
    children: [],
    background: [],
    queued: [],
    runs: [
      run("done", "completed", "2026-11-28T10:00:00Z", "2026-11-28T10:00:30Z"),
      run("stopped", "cancelled", "2026-11-28T10:01:00Z", "2026-11-28T10:01:05Z"),
      run("cut", "interrupted", "2026-11-28T10:02:00Z", "2026-11-28T10:02:05Z"),
      run("broke", "failed", "2026-11-28T10:03:00Z", "2026-11-28T10:03:05Z"),
      run("open", "running", "2026-11-28T10:04:00Z"),
      run("later", "queued"),
    ],
  });
  const pea = (timeline: ShellTimeline) =>
    timeline.events.flatMap((event) => (event.kind === "pea-run" ? [event] : []));

  it("omits runs without a document receipt", () => {
    const rows = pea(projectShellTimeline(document, [], [], [{ view }]));
    expect(rows).toEqual([]);
  });

  it("places a run on another document only when a receipt there names it", () => {
    const at = "2026-11-28T10:01:02.000Z";
    const receipt: HostLogEntry = {
      id: 1,
      at,
      event: {
        kind: "receipt",
        receipt: {
          schema: 1,
          id: "33333333-3333-4333-8333-333333333333",
          revision: 1,
          at,
          stamp: null,
          join: { requestId: "44444444-4444-4444-8444-444444444444" },
          body: {
            kind: "action",
            value: actionReceiptSchema.parse({
              id: "pea-action",
              key: "project.synchronize",
              caller: { kind: "pea", context: "c", thread, run: { thread, turn: "stopped" } },
              target: {
                kind: "document",
                key: other,
                fence: { incarnationId: "s", openId: "o", keyEpoch: 0 },
              },
              basis: null,
              input: {},
              steps: [],
              prepared: { state: "unprepared" },
              recovery: [],
              startedAt: at,
              state: "succeeded",
              result: {},
            }),
          },
        },
      },
    };
    const sessions = [{ view }];
    expect(pea(projectShellTimeline(other, [], [], sessions))).toEqual([]);
    const joined = projectShellTimeline(other, [], [receipt], sessions);
    expect(pea(joined).map(({ run, phase }) => [run, phase])).toEqual([
      [{ thread, turn: "stopped" }, "cancelled"],
    ]);
    // The receipt's caller and the Pea row carry the same run id.
    expect(joined.events.find(({ lane }) => lane === "machine")?.actor).toMatchObject({
      run: pea(joined)[0]!.run,
    });
  });

  const row = Schema.decodeUnknownSync(SessionRow)({
    ref: thread,
    title: view.title,
    root: thread,
    kind: "thread",
    phase: "running",
    updatedAt: "2026-11-28T10:04:00Z",
    archived: false,
    pinned: false,
    shelf: "active",
    autoSettle: true,
  });
  const readEvidence = (turn: string, key = document, session = thread): HostLogEntry => {
    const at = "2026-11-28T10:04:01.000Z";
    return {
      id: 1,
      at,
      event: {
        kind: "receipt",
        receipt: {
          schema: 1,
          id: crypto.randomUUID(),
          revision: 1,
          at,
          stamp: null,
          join: { requestId: crypto.randomUUID() },
          body: {
            kind: "document-read",
            run: { thread: session, turn },
            target: {
              key,
              fence: { incarnationId: "s", openId: "o", keyEpoch: 0 },
            },
          },
        },
      },
    };
  };
  function openLane(readSession: SessionEnginePort["readSession"], entries: HostLogEntry[] = []) {
    const directory = stateFixture(mkdtempSync(join(tmpdir(), "pe-timeline-")));
    return Effect.gen(function* () {
      const peaSessions = peaSessionPort();
      const workspace = new RouteWorkspace({
        registrations: [],
        store: fileRouteDocumentStore(directory),
      });
      let emit: Parameters<SessionEnginePort["observeRoster"]>[0] = () => {};
      // The Timeline starts from the production Register. Only the T3 wire and Machine are stubbed.
      const telemetry = createReceiptExport({
        journal: yield* ActionJournalService,
        root: directory,
        stamps: { host: null, web: null },
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => telemetry.close()));
      const host = yield* makeHostPeRoutes(
        "http://127.0.0.1:0",
        undefined,
        undefined,
        undefined,
        undefined,
        { workspace, registrations: [], peaSessions },
        undefined,
        telemetry,
        {
          readSession,
          observeRoster: (listener) => {
            emit = listener;
            return () => {};
          },
        } as SessionEnginePort,
      );
      yield* Effect.addFinalizer(() => Effect.promise(host.plugins.close));
      const machine = vi.spyOn(hostMachineFace, "observe").mockReturnValue(() => {});
      yield* Effect.addFinalizer(() => Effect.sync(() => void machine.mockRestore()));
      const release = host.register.start();
      yield* Effect.addFinalizer(() => Effect.sync(release));
      const port = inputPort({
        source: {} as never,
        workspace,
        marks: {} as never,
        run: (async () => undefined) as never,
        evaluation: "test",
        origin: () => null,
        revision: () => 0,
        shellLog: { read: () => ({ entries }) } as never,
        peaSessions,
      });
      return {
        publish: (value: SessionRow) => Effect.sync(() => emit([value])),
        read: (key = document) =>
          Effect.promise(async () =>
            pea((await port.take("shell-timeline", { document: key })) as ShellTimeline),
          ),
        subscribe: peaSessions.subscribe,
        /** The unread-reply count the Runs reading carries (null: not yet complete). */
        unreadChats: () =>
          (host.shell.read().Runs.outcome as { value: { unreadChats: number | null } }).value
            .unreadChats,
      };
    }).pipe(
      Effect.provide(HostDocumentMarks.none),
      Effect.provide(PictureCaptureStore.layer(directory)),
      Effect.provide(ActionJournalService.live(null, directory)),
      Effect.provide(NodeServices.layer),
    );
  }

  effectTest(
    "the production binding leaves runs without document receipts outside the document timeline",
    () =>
      Effect.gen(function* () {
        let current = view;
        const host = yield* openLane(() => Effect.sync(() => current));
        expect(yield* host.read()).toEqual([]);
        let announced = 0;
        const release = host.subscribe(() => announced++);
        yield* Effect.addFinalizer(() => Effect.sync(release));
        yield* host.publish(row);
        yield* Effect.yieldNow;
        expect(announced).toBe(1);
        expect((yield* host.read()).some(({ run }) => run.turn === "open")).toBe(false);
        expect((yield* host.read()).some(({ run }) => run.turn === "open")).toBe(false);
        expect(yield* host.read(other)).toEqual([]);
        expect(announced).toBe(1);
        const original = view.runs[0]!;
        current = {
          ...view,
          runs: [
            ...view.runs,
            { ...original, ref: { ...original.ref, turn: "retargeted" } },
            { ...original, ref: { ...original.ref, turn: "untargeted" } },
          ],
        };
        yield* host.publish({
          ...row,
          updatedAt: Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)("2026-11-28T10:05:00Z"),
        });
        expect((yield* host.read(other)).map(({ run }) => run.turn)).toEqual([]);
        expect(yield* host.read()).toEqual([]);
      }),
  );

  // Review (e0d6351e): the roster published a complete-looking reply reading before any chat's view
  // had loaded, so a surface took it as its baseline and the replies restored next popped again.
  const commits = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 150)));
  effectTest(
    "the reply reading stays incomplete until each chat in the roster had its view read",
    () =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>();
        const host = yield* openLane(() =>
          Effect.promise(() => gate.promise).pipe(Effect.as(view)),
        );
        yield* host.publish(row);
        yield* commits;
        expect(host.unreadChats(), "roster read, view still loading").toBeNull();
        gate.resolve();
        yield* commits;
        expect(host.unreadChats()).toBe(0);
      }),
  );

  effectTest("a chat whose view could not be read does not hold the reply reading back", () =>
    Effect.gen(function* () {
      const host = yield* openLane(() => Effect.fail("offline" as never));
      yield* host.publish(row);
      yield* TestClock.adjust("2 seconds");
      yield* commits;
      expect(host.unreadChats()).toBe(0);
    }),
  );

  effectTest(
    "the production binding retries a failed first read without another roster event",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const host = yield* openLane(() =>
          Effect.suspend(() => (++attempts === 1 ? Effect.fail("offline") : Effect.succeed(view))),
        );
        yield* host.publish(row);
        yield* TestClock.adjust("2 seconds");
        expect(attempts).toBe(2);
        expect((yield* host.read()).some(({ run }) => run.turn === "open")).toBe(false);
      }),
  );

  effectTest("a cold production binding reads runs in an archived session", () =>
    Effect.gen(function* () {
      const host = yield* openLane(() => Effect.succeed(view), [readEvidence("done")]);
      yield* host.publish({ ...row, archived: true });
      yield* Effect.yieldNow;
      expect((yield* host.read()).some(({ run }) => run.turn === "done")).toBe(true);
    }),
  );

  effectTest("an unreadable run is unknown and the same roster revision can recover it", () =>
    Effect.gen(function* () {
      let offline = false;
      let current = view;
      let attempts = 0;
      const host = yield* openLane(
        () =>
          Effect.suspend(() => {
            attempts++;
            return offline ? Effect.fail("offline") : Effect.succeed(current);
          }),
        [readEvidence("open")],
      );
      yield* host.publish(row);
      const open = () =>
        host.read().pipe(Effect.map((rows) => rows.find(({ run }) => run.turn === "open")));
      expect(yield* open()).toMatchObject({ phase: "running", endedAt: null });
      const next = {
        ...row,
        phase: "completed" as const,
        updatedAt: Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)("2026-11-28T10:05:00Z"),
      };
      offline = true;
      yield* host.publish(next);
      expect(yield* open()).toMatchObject({ phase: "unknown", endedAt: null });
      yield* TestClock.adjust("2 seconds");
      expect(attempts).toBe(5);
      offline = false;
      current = {
        ...view,
        runs: view.runs.map((run) =>
          run.ref.turn === "open" ? { ...run, phase: "completed", endedAt: next.updatedAt } : run,
        ),
      };
      yield* host.publish(next);
      expect(yield* open()).toMatchObject({
        phase: "completed",
        endedAt: Date.parse("2026-11-28T10:05:00Z"),
      });
    }),
  );

  it("does not use T3's rollback time as the end of a rewound run", () => {
    const capture = readFileSync(
      new URL("./fixtures/t3-engine/v0.1.13.ndjson", import.meta.url),
      "utf8",
    );
    const raw = capture
      .trim()
      .split("\n")
      .flatMap((line) => JSON.parse(line).values)
      .findLast((frame) => frame.kind === "snapshot" && frame.projection);
    const projection = Schema.decodeUnknownSync(Projection)(raw.projection);
    const [original] = projection.runs;
    const rewind = Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)("2026-11-28T11:00:00Z");
    const snapshot = new ThreadView({
      ...projection,
      runs: [{ ...original!, status: "rolled_back", completedAt: rewind }],
      messages: projection.messages.map((message) =>
        message.id === original?.userMessageId
          ? {
              ...message,
              context: {
                records: [
                  {
                    kind: "pea-context",
                    version: 1,
                    contextId: message.id,
                    label: "Pea context",
                    payload: { targets: [{ request: { kind: "document", key: document } }] },
                  },
                ],
              },
            }
          : message,
      ),
      visibleTurnItems: [],
    }).snapshot("fixture-env");
    expect(snapshot.runs[0]?.phase).toBe("rolled_back");
    expect(snapshot.runs[0]?.endedAt).toBeUndefined();
    expect(
      pea(
        projectShellTimeline(
          document,
          [],
          [readEvidence(original!.id, document, snapshot.ref)],
          [{ view: snapshot }],
        ),
      ),
    ).toMatchObject([{ phase: "rolled_back", endedAt: null }]);
  });
});
