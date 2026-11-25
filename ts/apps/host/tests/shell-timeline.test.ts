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
import { projectShellTimeline, shellTimelineLogFact } from "../src/reads/shell-timeline.ts";

const document = documentKeySchema.parse("model-a");
const other = documentKeySchema.parse("model-b");
const work = bindWork("findings", document);
const actor = { kind: "human", via: "local" } as const;
const patch = { op: "set", path: ["one"], value: 1 } as const;
const ack = (revision: number, kind: WorkWriteAck["kind"], key = work): WorkWriteAck => ({
  kind,
  key,
  ...(key.binding === "document" ? { eventScope: { document: key.target } } : {}),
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

  it("uses the turn's committed scope and strips caller credentials", () => {
    const at = "2026-11-25T00:00:00.000Z";
    const entry = (
      event: Extract<HostLogEntry["event"], { kind: "thread" }>["event"],
    ): HostLogEntry => ({ id: event.seq, at, event: { kind: "thread", thread: "t", event } });
    const log = [
      entry({
        seq: 1,
        at,
        kind: "prompt",
        turnId: "turn",
        text: "private",
        targets: [{ request: { kind: "document", key: document } }],
      }),
      entry({
        seq: 2,
        at,
        kind: "cancel_requested",
        turnId: "turn",
        door: "cancel",
        by: { kind: "external-mcp", context: "credential", label: "Pea" },
      }),
      entry({ seq: 3, at, kind: "turn_end", turnId: "turn", stopReason: "cancelled" }),
    ];
    const replay = projectShellTimeline(document, [], log);
    expect(replay.events.map((event) => event.kind)).toEqual([
      "pea-prompt",
      "pea-cancel",
      "pea-end",
    ]);
    expect(replay.events[1]?.actor).toEqual({ kind: "external-mcp", label: "Pea" });
    expect(JSON.stringify(replay)).not.toContain("private");
    expect(projectShellTimeline(other, [], log).events).toEqual([]);
    expect(projectShellTimeline(document, [], log)).toEqual(replay);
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
  expect(projectShellTimeline(document, [{ ...moved, eventScope: undefined }], []).events).toEqual(
    [],
  );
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
  expect(
    shellTimelineLogFact({
      id: 1,
      at,
      event: {
        kind: "thread",
        thread: "t",
        event: {
          kind: "title_changed",
          seq: 1,
          at,
          title: "Noise",
        },
      },
    }),
  ).toBe(false);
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
        "human",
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
        undefined,
        actor,
      );
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
    const edit = (await host.workspace.timeline([work], "human", [])).undo;
    expect(edit).not.toBeNull();
    const restored = await host.workspace.step(
      [work],
      "human",
      "undo",
      edit!.ref,
      async () => [],
      actor,
    );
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
