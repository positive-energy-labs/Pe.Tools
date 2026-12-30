import type { RoomTerminals } from "@pe/ducts/contract/duct-systems/ducts-read";
import type { DuctsDesign } from "@pe/ducts/contract/system-work";
import type { DecisionsReading, RecordedStanding } from "@pe/host-contracts/agent/decision";
import {
  decisionKey,
  decisionSubjectSchema,
  type DecisionKey,
  type DecisionSubject,
} from "@pe/host-contracts/agent/decision-key";
import { z } from "zod";
import { airTypesOf } from "./air-types.ts";
import { elementLabeler } from "./element-label.ts";
import type { DuctSnapshot } from "./types.ts";
import { cfmWords } from "./words.ts";
import { elementSubject } from "./work-subject.ts";

export const ROOM_FLOW = "rooms:";
const CELL = "room-terminals";
const SHARE_TOLERANCE = 0.001;
const assigned = z
  .array(
    z.strictObject({
      terminal: decisionSubjectSchema,
      share: z.number().positive().max(1).optional(),
    }),
  )
  .min(1);
type Assigned = z.output<typeof assigned>;

interface RoomRow {
  readonly label: string;
  readonly values: Readonly<Record<string, { readonly value: unknown }>>;
  readonly facts?: Readonly<Record<string, unknown>>;
}
export type RoomsRead =
  | { readonly ok: true; readonly rows: ReadonlyMap<DecisionSubject, RoomRow> }
  | { readonly ok: false; readonly reason: string };

export const roomTerminalsKey = (room: string): DecisionKey =>
  decisionKey({ product: "ducts", cell: CELL, subject: decisionSubjectSchema.parse(room) });
export const isRoomTerminals = ({ product, cell }: DecisionKey) =>
  product === "ducts" && cell === CELL;

const valuesOf = ({ contested, open, inEffect }: RecordedStanding) =>
  (contested ? open : inEffect ? [inEffect] : []).flatMap(({ decision }) =>
    decision.kind === "value" ? [decision] : [],
  );
export const recordedRooms = (reading: DecisionsReading | null | undefined) =>
  (reading?.decisions ?? []).filter((row) => isRoomTerminals(row.key) && valuesOf(row).length);

const shareProblem = (parts: Assigned): string | null => {
  const shares = parts.flatMap(({ share }) => share ?? []);
  const total = shares.reduce((sum, share) => sum + share, 0);
  if (new Set(parts.map(({ terminal }) => terminal)).size < parts.length)
    return "a terminal is listed twice";
  if (!shares.length) return null;
  if (shares.length < parts.length) return "give every terminal a share, or none";
  return Math.abs(total - 1) > SHARE_TOLERANCE
    ? `the shares make ${Math.round(total * 1000) / 10}%, not 100%`
    : null;
};

function roomTerminals(
  room: DecisionSubject,
  parts: Assigned,
  row: RoomRow | undefined,
  blocked: string | null,
): RoomTerminals {
  const value = (field: string) => row?.values[field]?.value ?? null;
  const text = (field: string) => z.string().nullable().catch(null).parse(value(field));
  const cfm = z.number().nullable().catch(null).parse(value("supply"));
  const review = text("review");
  const problem =
    blocked ??
    shareProblem(parts) ??
    (!row
      ? "this room is not on any plan Pe can read"
      : value("contested") === true
        ? "two airflows are recorded for this room; accept one in Rooms"
        : null);
  return {
    room,
    label: row?.label ?? "A room",
    level: text("level"),
    cfm,
    decision: text("decision"),
    review,
    terminals: parts.map(({ terminal, share = 1 / parts.length }) => ({
      terminal,
      name: terminal,
      share,
      cfm: problem || cfm === null ? null : cfm * share,
    })),
    recorded: false,
    contested: false,
    saw: [],
    blocked: problem,
    notes: [
      ...(row && cfm === null
        ? ["No airflow is accepted for this room, so its terminals keep their Revit airflow."]
        : []),
      ...(review === "changed"
        ? [
            `Needs review: the load report changed since ${cfmWords(cfm)} was accepted. This airflow was not updated.`,
          ]
        : review === "cant-check" && cfm !== null
          ? ["The load report behind this airflow can't be checked here."]
          : []),
    ],
  };
}

export function roomRows(
  reading: DecisionsReading | null | undefined,
  rooms: RoomsRead,
): RoomTerminals[] {
  const held = recordedRooms(reading).map((standing) => {
    const values = valuesOf(standing).map(({ value }) => assigned.safeParse(value));
    const parts = values.flatMap(({ data }) => data ?? []);
    return {
      standing,
      room: standing.key.subject,
      unread: values.some(({ success }) => !success),
      parts: standing.contested
        ? [...new Set(parts.map(({ terminal }) => terminal))].map((terminal) => ({ terminal }))
        : parts,
    };
  });
  const row = (room: DecisionSubject) => (rooms.ok ? rooms.rows.get(room) : undefined);
  return held.map(({ standing, room, unread, parts }) => {
    const rival = held.find(
      (other) =>
        other.room !== room &&
        other.parts.some(({ terminal }) => parts.some((part) => part.terminal === terminal)),
    );
    const blocked = unread
      ? "its recorded terminals can't be read; withdraw them and accept again"
      : standing.contested
        ? "people recorded different terminals for this room; withdraw them and accept again"
        : rival
          ? `${row(rival.room)?.label ?? "another room"} also has one of its terminals`
          : rooms.ok
            ? null
            : `room airflow can't be read: ${rooms.reason}`;
    const { contested, replaces } = standing;
    return {
      ...roomTerminals(room, parts, row(room), blocked),
      recorded: true,
      author: standing.inEffect?.decision.proposedBy.kind === "person" ? "human" : "pea",
      contested,
      saw: replaces,
    };
  });
}

export const roomFlows = (rooms: readonly RoomTerminals[]): DuctsDesign["flows"] =>
  Object.fromEntries(
    rooms.flatMap(({ label, blocked, decision, terminals, author }) =>
      terminals.flatMap(({ terminal, cfm }): [string, DuctsDesign["flows"][string]][] =>
        blocked
          ? [[terminal, { invalid: `${label}: ${blocked}` }]]
          : !author || cfm === null
            ? []
            : [[terminal, { edit: { value: cfm, by: author, ref: `${ROOM_FLOW}${decision}` } }]],
      ),
    ),
  );

export function nameTerminals(
  rooms: readonly RoomTerminals[],
  snapshot: Pick<DuctSnapshot, "nodes" | "segments" | "levels">,
): RoomTerminals[] {
  const name = elementLabeler(snapshot, { unique: true });
  const names = new Map<string, string>(
    snapshot.nodes.map((node) => [elementSubject(node), name(node.id)]),
  );
  return rooms.map((room) => {
    const gone = room.terminals.filter(({ terminal }) => !names.has(terminal)).length;
    return {
      ...room,
      terminals: room.terminals.map((part) => ({
        ...part,
        name: names.get(part.terminal) ?? "a terminal no longer in this model",
      })),
      notes: gone
        ? [
            ...room.notes,
            `${gone} of its terminals ${gone === 1 ? "is" : "are"} no longer in this model. Their share is not given to the others.`,
          ]
        : room.notes,
    };
  });
}

function inside(outline: readonly (readonly number[])[], [x = 0, y = 0]: readonly number[]) {
  let within = false;
  outline.forEach(([ax = 0, ay = 0], index) => {
    const [bx = 0, by = 0] = outline.at(index - 1)!;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) within = !within;
  });
  return within;
}
const outlineOf = z.array(z.array(z.number())).catch([]);

export const supplyTerminals = (snapshot: DuctSnapshot, held: readonly RoomTerminals[]) => {
  const air = airTypesOf(snapshot);
  const taken = new Set<string>(
    held.flatMap(({ terminals }) => terminals.map(({ terminal }) => terminal)),
  );
  return snapshot.nodes.filter(
    (node) =>
      node.kind === "terminal" && air.get(node.id) === "supply" && !taken.has(elementSubject(node)),
  );
};

export function proposeRooms(
  rooms: Extract<RoomsRead, { ok: true }>["rows"],
  held: readonly RoomTerminals[],
  terminals: readonly DuctSnapshot["nodes"][number][],
  levels: DuctSnapshot["levels"],
): { rooms: RoomTerminals[]; unplaced: DuctSnapshot["nodes"] } {
  const recorded = new Set(held.map(({ room }) => room));
  const levelOf = new Map(levels.map(({ id, name }) => [id, name]));
  const outlines = [...rooms].map(([room, row]) => ({
    room,
    level: row.values.level?.value,
    outline: outlineOf.parse(row.facts?.outline),
  }));
  const found = new Map<DecisionSubject, Assigned>();
  const unplaced: DuctSnapshot["nodes"] = [];
  for (const node of terminals) {
    const { point } = node;
    const level = node.levelId == null ? undefined : levelOf.get(node.levelId);
    const around =
      point && level !== undefined
        ? outlines.filter((room) => room.level === level && inside(room.outline, point))
        : [];
    const [only] = around;
    if (!only || around.length > 1 || recorded.has(only.room)) unplaced.push(node);
    else
      found.set(only.room, [
        ...(found.get(only.room) ?? []),
        { terminal: decisionSubjectSchema.parse(elementSubject(node)) },
      ]);
  }
  return {
    rooms: [...found].map(([room, parts]) => roomTerminals(room, parts, rooms.get(room), null)),
    unplaced,
  };
}
