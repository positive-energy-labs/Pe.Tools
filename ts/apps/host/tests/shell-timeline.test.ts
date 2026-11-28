import { fixture } from "./host-read-graph.test-support.ts";
import { describe, expect, it } from "vite-plus/test";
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
import { SessionView } from "@pe/agent-contracts/pea-session";
import { Schema } from "effect";
import { inputPort } from "../src/reads/inputs.ts";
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
      ref: { session: "s", openId: "o" },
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
  const run = (turn: string, phase: string, startedAt?: string, endedAt?: string) => ({
    ref: { thread, turn },
    phase,
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
  });
  const view = Schema.decodeUnknownSync(SessionView)({
    ref: thread,
    title: "Balance the ducts",
    lineage: { root: thread },
    model: { provider: "codex", model: "fixture" },
    delivery: { busy: true, steerBlocked: false, run: { thread, turn: "open" } },
    queueHeld: false,
    queue: [],
    items: [],
    children: [],
    background: [],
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

  it("shows each started run of a session that targets the document as a span with its own ending", () => {
    const rows = pea(projectShellTimeline(document, [], [], [{ view, targets: [document] }]));
    expect(rows.map(({ run, phase, endedAt }) => [run.turn, phase, endedAt !== null])).toEqual([
      ["done", "completed", true],
      ["stopped", "cancelled", true],
      ["cut", "interrupted", true],
      ["broke", "failed", true],
      ["open", "running", false],
    ]);
    expect(rows[1]).toMatchObject({
      lane: "pea",
      at: Date.parse("2026-11-28T10:01:00Z"),
      endedAt: Date.parse("2026-11-28T10:01:05Z"),
      run: { thread, turn: "stopped" },
      actor: { kind: "pea", thread, run: { thread, turn: "stopped" } },
      target: { kind: "thread", thread },
      label: "Balance the ducts",
    });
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
                ref: { session: "s", openId: "o" },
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
    const sessions = [{ view, targets: [document] }];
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

  it("reaches the Timeline read through the bound port and announces a change", async () => {
    const sessions = peaSessionPort();
    const port = inputPort({
      source: {} as never,
      workspace: { documentWorkHistory: async () => [] } as never,
      marks: {} as never,
      run: (async () => undefined) as never,
      evaluation: "test",
      origin: () => null,
      revision: () => 0,
      shellLog: { read: () => ({ entries: [] }) } as never,
      peaSessions: sessions,
    });
    const read = async () =>
      pea((await port.take("shell-timeline", { document })) as ShellTimeline);
    // No engine bound: the lane is empty.
    expect(await read()).toEqual([]);
    let announced = 0;
    sessions.subscribe(() => announced++);
    sessions.bind(() => [{ view, targets: [document] }]);
    sessions.changed();
    expect(announced).toBe(1);
    expect((await read()).map(({ phase }) => phase)).toEqual([
      "completed",
      "cancelled",
      "interrupted",
      "failed",
      "running",
    ]);
  });
});
