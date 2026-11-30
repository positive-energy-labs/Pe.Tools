// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  actionStatusSchema,
  bindWork,
  routeAddress,
  shellTimelineEventSchema,
  type ShellTimelineEvent,
} from "@pe/agent-contracts";
import { receiptCursorSchema } from "../../../../packages/agent-contracts/src/work-journal-door";
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture";
import { peReadings } from "../host/resource-stream";
import * as timeline from "./timeline";
import { ShellTimelineBand } from "./shell-timeline";
import type { TimelineOwner } from "./situation-band";
import { TooltipProvider } from "@pe/kit/lang/tooltip";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const document = fixtureDocumentKey("Timeline");
const at = 1_790_000_000_000;
const [pointSchema, peaSchema] = shellTimelineEventSchema.options;
type Point = Exclude<ShellTimelineEvent, { kind: "pea-run" }>;
const event = (kind: Point["kind"], revision: number): Point => ({
  kind,
  lane: kind.startsWith("work-") ? "work" : "machine",
  scope: { document },
  source: { owner: "work", id: "same-source", revision },
  at,
  label: `Change ${revision}`,
  detail: "Recorded occurrence",
  actor: revision === 0 ? { kind: "human", via: "local", login: "Casey" } : null,
  target: null,
});

test("document history replaces retained host order after invalidation and reconnect", async () => {
  const listeners: ((frame: Parameters<Parameters<typeof peReadings.subscribe>[1]>[0]) => void)[] =
    [];
  const unsubscribe = vi.spyOn(peReadings, "subscribe").mockImplementation((_request, accept) => {
    listeners.push(accept);
    return () => {};
  });
  const before = [event("work-edit", 0), event("work-edit", 1), event("run-held", 2)];
  const after = [...before, event("work-restore", 3), event("run-succeeded", 4)];
  let events = before;
  const response = vi.fn(async (_name: string, _input: unknown) =>
    Response.json({
      generation: 0,
      version: events.length,
      state: "current",
      value: { evaluation: "fixture", coverage: { refused: [], unknown: [] }, data: { events } },
    }),
  );
  const one = vi.fn(),
    two = vi.fn();
  const open = () => {
    const stops = [
      timeline.openShellTimeline(document, one, { response }),
      timeline.openShellTimeline(document, two, { response }),
    ];
    return () => stops.forEach((stop) => stop());
  };
  const publish = (state: string) =>
    listeners.forEach((accept) =>
      accept({
        kind: "snapshot",
        key: "publication",
        value: { generation: 0, state, version: events.length },
      }),
    );
  let stop: (() => void) | undefined;
  try {
    stop = open();
    publish("absent");
    await vi.waitFor(() => {
      expect(one).toHaveBeenLastCalledWith({ events: before }, null);
      expect(two).toHaveBeenLastCalledWith({ events: before }, null);
    });
    events = after;
    listeners.forEach((accept) => accept({ kind: "stale", key: "publication" }));
    publish("refresh-needed");
    await vi.waitFor(() => {
      expect(one).toHaveBeenLastCalledWith({ events: after }, null);
      expect(two).toHaveBeenLastCalledWith({ events: after }, null);
    });
    expect(
      response.mock.calls.every(
        ([name, payload]) =>
          name === "reads.value" &&
          Reflect.get(payload as object, "body").read === "shell.timeline",
      ),
    ).toBe(true);
    expect(response).toHaveBeenCalledWith(
      "reads.value",
      expect.objectContaining({
        body: expect.objectContaining({ args: { document } }),
      }),
    );
  } finally {
    stop?.();
    unsubscribe.mockRestore();
  }
});

test("dense simultaneous events retain one nonoverlapping hit target per occurrence", () => {
  const kinds = pointSchema.shape.kind.options;
  const events = kinds.map(event);
  const positions = timeline.timelinePositions(events, at);
  for (const lane of ["work", "pea", "machine"]) {
    const offsets = events.flatMap((value, i) => (value.lane === lane ? [positions[i]!] : []));
    offsets
      .slice(1)
      .forEach((offset, i) => expect(offsets[i]! - offset).toBeGreaterThanOrEqual(24));
  }
});

test("targets use typed thread, receipt, document and exact Work identity", () => {
  expect(
    timeline.timelineDestination({ kind: "thread", thread: "thread:a/b" }, document),
  ).toContain("thread=thread%3Aa%2Fb");
  const destination = timeline.timelineDestination({ kind: "run", id: "receipt:1" }, document)!;
  const search = new URL(destination, "http://fixture").searchParams;
  expect(routeAddress("ops").read(Object.fromEntries(search)).page.actionId).toBe("receipt:1");
  expect(timeline.timelineDestination({ kind: "document", document }, document)).toContain(
    "target=",
  );
  expect(
    timeline.timelineDestination(
      {
        kind: "work",
        work: bindWork("families", document, "system-a"),
        revision: 2,
      },
      document,
    ),
  ).toContain("work=system-a");
});

test("the band renders every host occurrence, with actor details and typed run and Stop controls", async () => {
  const documentEvent = {
    ...event("document-moved", 9),
    target: { kind: "document", document },
  } as const;
  const run = { ...event("run-start", 10), target: { kind: "run", id: "receipt:one" } } as const;
  const events = [
    event("work-edit", 0),
    event("work-edit", 1),
    documentEvent,
    run,
    ...pointSchema.shape.kind.options.map((kind, index) => event(kind, index + 20)),
    {
      ...event("work-edit", 50),
      actor: { kind: "external-mcp", label: "Pea" },
    } satisfies ShellTimelineEvent,
    ...peaSchema.shape.phase.options.map(
      (phase, index): ShellTimelineEvent => ({
        ...event("work-edit", 60 + index),
        kind: "pea-run",
        lane: "pea",
        source: { owner: "thread", id: "thread", revision: index },
        run: { thread: "thread", turn: `turn-${index}` },
        phase,
        endedAt: ["running", "rolled_back", "unknown"].includes(phase) ? null : at + 65_000,
        label: `Session ${phase}`,
      }),
    ),
  ];
  vi.spyOn(peReadings, "subscribe").mockImplementation((_request, accept) => {
    accept({ kind: "snapshot", key: "pub", value: { generation: 0, state: "absent" } });
    return () => {};
  });
  const read = vi
    .spyOn(await import("../host/pe-client").then((m) => m.peClient), "response")
    .mockImplementation(async () =>
      Response.json({
        generation: 0,
        version: 1,
        state: "current",
        value: { evaluation: "fixture", coverage: { refused: [], unknown: [] }, data: { events } },
      }),
    );
  const status = actionStatusSchema.parse({
    id: run.target.id,
    key: "test.write",
    state: "running",
    caller: { kind: "human", via: "local" },
    basis: null,
    target: { kind: "host" },
    input: {},
    startedAt: new Date(at).toISOString(),
  });
  let updateReceipt: (cancellationRequested: boolean) => void = () => {};
  const owner: TimelineOwner = {
    subscribe: () => () => {},
    revision: () => 0,
    timeline: () => null,
    timelineRefusal: () => null,
    stepTimeline: async () => null,
    reviewProblem: () => null,
    pendingEdits: () => [
      {
        id: "refused-edit",
        status: "refused",
        label: "Refused edit",
        reason: "Work changed",
        input: {
          kind: "apply",
          expectedRevision: 2,
          press: "refused-edit",
          patches: [],
          label: "Refused edit",
        },
      },
    ],
    discardIntent: vi.fn(),
    commandStatuses: () => ({
      subscribe(deliver) {
        updateReceipt = (cancellationRequested) =>
          deliver({
            kind: "receipt",
            cursor: receiptCursorSchema.parse(1),
            receipt: { ...status, cancellationRequested },
          });
        updateReceipt(false);
        return () => {};
      },
    }),
    stopCommand: vi.fn(async () => {}),
  };
  render(
    <TooltipProvider delay={0}>
      <ShellTimelineBand
        document={document}
        owner={owner}
        recorded={<span>Recorded points fixture</span>}
      />
    </TooltipProvider>,
  );
  const work = within(screen.getByRole("group", { name: "Work" }));
  const first = await work.findByLabelText(/Change 0.*Casey/);
  const second = work.getByLabelText(/Change 1.*Actor unrecorded/);
  expect(screen.getByLabelText(/Change 50.*MCP.*Pea/)).toBeTruthy();
  const marks = screen.getByRole("region", { name: "Timeline" }).querySelectorAll("[data-event]");
  expect(marks).toHaveLength(events.length);
  expect(new Set([...marks].map((mark) => mark.getAttribute("data-event"))).size).toBe(
    pointSchema.shape.kind.options.length + 1,
  );
  const pea = within(screen.getByRole("group", { name: "Pea" }));
  expect(pea.getByLabelText(/Pea cancelled · Session cancelled.*1m 5s/)).toBeTruthy();
  expect(pea.getByLabelText(/Pea interrupted · Session interrupted/)).toBeTruthy();
  expect(pea.getByLabelText(/Pea failed · Session failed/)).toBeTruthy();
  expect(pea.getByLabelText(/Pea finished · Session completed/)).toBeTruthy();
  expect(pea.getByLabelText(/Pea running · Session running.*still open/)).toBeTruthy();
  expect(pea.getByLabelText(/Pea status unknown · Session unknown.*end unknown/)).toBeTruthy();
  expect(pea.getByLabelText(/Pea rewound · Session rolled_back.*end unknown/)).toBeTruthy();
  act(() => first.focus());
  expect((await screen.findByRole("tooltip")).textContent).toContain("Recorded occurrence");
  act(() => second.focus());
  await waitFor(() =>
    expect(screen.getByRole("tooltip").textContent).toContain("Actor unrecorded"),
  );
  expect(screen.getByRole("link", { name: /Change 10/ }).getAttribute("href")).toBe(
    timeline.timelineDestination(run.target, document),
  );
  fireEvent.click(screen.getByRole("button", { name: "Timeline controls" }));
  expect(screen.getByText("Recorded points fixture")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Discard Refused edit" }));
  expect(owner.discardIntent).toHaveBeenCalledWith("refused-edit");
  fireEvent.click(screen.getByRole("button", { name: "Stop command" }));
  expect(owner.stopCommand).toHaveBeenCalledWith("receipt:one");
  act(() => updateReceipt(true));
  expect(screen.queryByRole("button", { name: "Stop command" })).toBeNull();
  expect(read).toHaveBeenCalledWith(
    "reads.value",
    expect.objectContaining({
      body: expect.objectContaining({ read: "shell.timeline", args: { document } }),
    }),
  );
});
