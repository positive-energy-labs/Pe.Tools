import { standing, type DecisionsReading } from "@pe/host-contracts/agent/decision";
import { decisionSubjectSchema } from "@pe/host-contracts/agent/decision-key";
import { expect, test } from "vite-plus/test";
import { resolveFlow } from "./calc/inputs.ts";
import { workLayer } from "./input-layers.ts";
import {
  nameTerminals,
  proposeRooms,
  roomRows,
  roomTerminalsKey,
  supplyTerminals,
  type RoomsRead,
} from "./room-terminals.ts";
import { withRecorded } from "./rulings.ts";
import { factOf, nodeOf, snapshotOf, systemOf, uniqueIdOf } from "./snapshot.fixture.ts";
import { designOf } from "./test-design.ts";
import { elementSubject } from "./work-subject.ts";

const SHA = "d".repeat(64);
const at = (id: number) =>
  decisionSubjectSchema.parse(elementSubject({ uniqueId: uniqueIdOf(id) }));
const room = (name: string) => decisionSubjectSchema.parse(`UniqueId:room-${name}`);
const square = (x: number, size = 10) => [
  [x, 0],
  [x + size, 0],
  [x + size, size],
  [x, size],
];
const row = (label: string, supply: number | null, x: number, over: object = {}, size = 10) =>
  [
    room(label),
    {
      label,
      values: {
        supply: { value: supply },
        level: { value: "Level 1" },
        decision: { value: supply === null ? null : SHA },
        contested: { value: false },
        review: { value: supply === null ? null : "unchanged" },
        ...over,
      },
      facts: { outline: square(x, size) },
    },
  ] as const;
const reads = (...rows: ReturnType<typeof row>[]): Extract<RoomsRead, { ok: true }> => ({
  ok: true,
  rows: new Map(rows),
});
type Part = { terminal: string; share?: number };
const recorded = (
  entries: readonly (readonly [string, readonly Part[], (readonly Part[])?])[],
): DecisionsReading => ({
  problem: null,
  heard: [],
  unusable: 0,
  decisions: entries.map(([label, ...values]) => {
    const key = roomTerminalsKey(room(label));
    const open = values.flatMap((value, index) =>
      value
        ? [
            {
              sha256: String(index).repeat(64),
              decision: {
                v: 1 as const,
                kind: "value" as const,
                key,
                label,
                value: value.map((part) => ({ ...part })),
                why: "",
                proposedBy: { kind: "person" as const, key: "ana@firm" as never },
                recordedBy: "ana@firm" as never,
                recordedAt: "2026-12-24T00:00:00.000Z",
                replaces: [],
              },
            },
          ]
        : [],
    );
    return {
      key,
      open,
      replaces: open.map(({ sha256 }) => sha256),
      contested: open.length > 1,
      inEffect: open[0]!,
    };
  }),
});
const terminal = (id: number, x: number, over: object = {}) =>
  nodeOf(id, "terminal", {
    levelId: 1,
    point: [x, 5, 9],
    systemName: "SA",
    facts: [factOf("flow", 77)],
    ...over,
  });
const snapshot = snapshotOf({
  levels: [
    { id: 1, name: "Level 1", elevationFt: 0 },
    { id: 2, name: "Level 2", elevationFt: 10 },
  ],
  systems: [
    systemOf(1, { name: "SA", classification: "Supply Air" }),
    systemOf(2, { name: "RA", classification: "Return Air" }),
  ],
  nodes: [
    terminal(1, 2),
    terminal(2, 8),
    terminal(3, 5, { systemName: "RA" }),
    terminal(4, 25),
    terminal(5, 2, { levelId: 2 }),
    terminal(6, 42),
    terminal(7, 5, { point: null }),
  ],
});
const flowOf = (reading: DecisionsReading, rooms: RoomsRead, id: number, typed?: number) => {
  const doc = designOf(
    typed === undefined ? {} : { flows: { [at(id)]: { edit: { by: "human", value: typed } } } },
  );
  const design = withRecorded(doc, reading, roomRows(reading, rooms));
  const node = snapshot.nodes.find((n) => n.id === id)!;
  return resolveFlow(node, { snapshot, work: workLayer(design) });
};
const PAIR = [{ terminal: at(1) }, { terminal: at(2) }];

test("each room is offered the supply terminals inside its outline on its level, and an ambiguous one is left out", () => {
  const rooms = reads(
    row("Kitchen", 120, 0),
    row("Hall", 50, 20),
    row("Suite", 90, 40),
    row("Closet", 10, 40, {}, 6),
  );
  const { rooms: offered, unplaced } = proposeRooms(
    rooms.rows,
    [],
    supplyTerminals(snapshot, []),
    snapshot.levels,
  );
  expect(offered).toMatchObject([
    {
      label: "Kitchen",
      terminals: [1, 2].map((id) => ({ terminal: at(id), share: 0.5, cfm: 60 })),
    },
    { label: "Hall", terminals: [{ terminal: at(4), share: 1, cfm: 50 }] },
  ]);
  expect(unplaced.map(({ id }) => id)).toEqual([5, 6, 7]);
  const held = roomRows(recorded([["Kitchen", [{ terminal: at(1) }]]]), rooms);
  expect(supplyTerminals(snapshot, held).map(({ id }) => id)).toEqual([2, 4, 5, 6, 7]);
});

test("a recorded room prices its terminals by equal or stated share, under a typed value and over Revit", () => {
  const rooms = reads(row("Kitchen", 120, 0));
  const equal = recorded([["Kitchen", PAIR]]);
  expect(flowOf(equal, rooms, 1)).toMatchObject({ value: 60, source: "Work", ref: `rooms:${SHA}` });
  expect(flowOf(equal, rooms, 1, 45)).toMatchObject({ value: 45 });
  expect(flowOf(equal, rooms, 4)).toMatchObject({ value: 77, source: "model" });
  const stated = recorded([
    [
      "Kitchen",
      [
        { terminal: at(1), share: 0.75 },
        { terminal: at(2), share: 0.25 },
      ],
    ],
  ]);
  expect([1, 2].map((id) => flowOf(stated, rooms, id).value)).toEqual([90, 30]);
  const zero = reads(row("Kitchen", 0, 0));
  expect(flowOf(equal, zero, 1)).toMatchObject({ status: "valid", value: 0 });
});

test.each([
  [
    "shares that do not make 1",
    recorded([
      [
        "Kitchen",
        [
          { terminal: at(1), share: 0.75 },
          { terminal: at(2), share: 0.5 },
        ],
      ],
    ]),
    reads(row("Kitchen", 120, 0)),
    "the shares make 125%, not 100%",
  ],
  [
    "a share on only one terminal",
    recorded([["Kitchen", [{ terminal: at(1), share: 0.5 }, { terminal: at(2) }]]]),
    reads(row("Kitchen", 120, 0)),
    "give every terminal a share, or none",
  ],
  [
    "a terminal two rooms claim",
    recorded([
      ["Kitchen", PAIR],
      ["Hall", [{ terminal: at(1) }]],
    ]),
    reads(row("Kitchen", 120, 0), row("Hall", 50, 20)),
    "Hall also has one of its terminals",
  ],
  [
    "two people's terminals for one room",
    recorded([["Kitchen", PAIR, [{ terminal: at(1) }]]]),
    reads(row("Kitchen", 120, 0)),
    "people recorded different terminals",
  ],
  [
    "two airflows recorded in Rooms",
    recorded([["Kitchen", PAIR]]),
    reads(row("Kitchen", 120, 0, { contested: { value: true } })),
    "two airflows are recorded",
  ],
  ["a room no plan shows", recorded([["Kitchen", PAIR]]), reads(), "not on any plan Pe can read"],
  [
    "rooms that cannot be read",
    recorded([["Kitchen", PAIR]]),
    { ok: false, reason: "Revit is busy" } as const,
    "room airflow can't be read: Revit is busy",
  ],
])("%s blocks the room by name and never falls back to Revit", (_, reading, rooms, reason) => {
  const [first] = roomRows(reading, rooms);
  expect(first!.blocked).toContain(reason);
  expect(flowOf(reading, rooms, 1)).toMatchObject({ status: "invalid", value: null });
  expect(flowOf(reading, rooms, 1, 45)).toMatchObject({ status: "valid", value: 45 });
});

test("a terminal gone from the model is named and its share stays its own", () => {
  const rooms = reads(row("Kitchen", 120, 0));
  const reading = recorded([["Kitchen", [...PAIR, { terminal: at(99) }]]]);
  const [named] = nameTerminals(roomRows(reading, rooms), snapshot);
  expect(named!.notes).toEqual([expect.stringContaining("1 of its terminals is no longer")]);
  expect(flowOf(reading, rooms, 1).value).toBe(40);
});

test("a changed report's note rounds the accepted airflow as the row does and leaves its value alone", () => {
  const rooms = reads(row("Kitchen", 418.67, 0, { review: { value: "changed" } }));
  const [kitchen] = roomRows(recorded([["Kitchen", PAIR]]), rooms);
  expect(kitchen!.notes).toEqual([
    "Needs review: the load report changed since 418.7 cfm was accepted. This airflow was not updated.",
  ]);
  expect(kitchen!.cfm).toBe(418.67);
  expect(kitchen!.terminals.map(({ cfm }) => cfm)).toEqual([209.335, 209.335]);
});

test("a room with no accepted airflow says so and keeps the Revit value", () => {
  const rooms = reads(row("Kitchen", null, 0));
  const reading = recorded([["Kitchen", PAIR]]);
  expect(roomRows(reading, rooms)[0]).toMatchObject({
    blocked: null,
    notes: [expect.stringContaining("No airflow is accepted")],
  });
  expect(flowOf(reading, rooms, 1)).toMatchObject({ value: 77, source: "model" });
});

test("a terminal assignment Pea recorded contributes no flow until accepted and retains its author", () => {
  const reading = recorded([["Kitchen", PAIR]]);
  const rooms = reads(row("Kitchen", 120, 0));
  const entry = reading.decisions[0]!;
  const source = entry.open[0]!;
  const proposal = {
    ...source,
    decision: { ...source.decision, proposedBy: { kind: "pea" as const } },
  };
  const waiting = { ...reading, decisions: [{ key: entry.key, ...standing([proposal]) }] };
  expect(roomRows(waiting, rooms)).toEqual([]);
  expect(flowOf(waiting, rooms, 1)).toMatchObject({ value: 77, source: "model" });
  const accepted = {
    ...proposal,
    decision: { ...proposal.decision, acceptedBy: source.decision.recordedBy },
  };
  const settled = { ...reading, decisions: [{ key: entry.key, ...standing([accepted]) }] };
  expect(roomRows(settled, rooms)).toMatchObject([{ author: "pea" }]);
  expect(flowOf(settled, rooms, 1)).toMatchObject({ value: 60, source: "Work" });
});
