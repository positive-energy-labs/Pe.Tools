import { isDeepStrictEqual } from "node:util";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { stateTree } from "@pe/host-contracts/service-identity";
import { read } from "@pe/host-contracts/kinds";
import { openShellState, placesKind } from "../src/places.ts";

const roots: string[] = [];
const machine = () => {
  const root = mkdtempSync(join(tmpdir(), "places-"));
  roots.push(root);
  return stateTree(root);
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const places = [
  {
    id: "00000000-0000-4000-8000-000000000001",
    route: "fans",
    document: null,
    work: null,
    fields: {},
    at: "2026-11-13T00:00:00Z",
  },
];
const open = {
  kind: "open-place",
  reads: {},
  id: places[0]!.id,
  route: "fans",
  document: null,
  work: null,
  at: places[0]!.at,
} as const;

const current = {
  format: 2,
  places,
  delivered: {},
  seen: {},
  selected: null,
  lineage: {},
  lineageThrough: {},
  saveAs: [],
};
const { saveAs: _saveAs, ...withoutSaveAs } = current;
const { format: _format, ...textFields } = current;
/** The retired shapes (ruling 5 and 1): a link per Place, and per-document parks. No migration. */
const retired = {
  ...current,
  places: [{ id: places[0]!.id, route: "fans", link: "/fans?target=A", at: places[0]!.at }],
  fields: { A: { revision: 1, value: { "place:x:fan": "[]" } } },
  fieldOrder: {},
};
const disposition = { confirmed: { kind: "ack", revision: 4 } };

test.each([
  ["an old Places file", JSON.stringify({ places, disposition })],
  ["a Places file with extra keys", JSON.stringify({ ...current, disposition })],
  ["a Places file missing its journal", JSON.stringify(withoutSaveAs)],
  ["a Places file with links and parks", JSON.stringify(retired)],
  // Fields as link text (`"\"pod\""`), before Places held values: reset the whole file.
  [
    "a Places file of field text",
    JSON.stringify({
      ...textFields,
      places: [{ ...places[0], fields: { contextRadiusFt: "15" } }],
    }),
  ],
  ["malformed Places JSON", '{"places":'],
])("%s starts empty and the first persist writes the current shape", (_label, bytes) => {
  const root = machine();
  const file = placesKind.in(root);
  mkdirSync(root.state);
  writeFileSync(file.path, bytes);
  const shell = openShellState(root);
  expect(shell.read().Places.outcome).toEqual({
    kind: "success",
    value: { places: [] },
  });
  expect(shell.read().Runs.outcome).toMatchObject({ value: { delivered: {}, seen: {} } });

  expect(read(file)).toMatchObject({ kind: "missing" });
  expect(readFileSync(file.path, "utf8")).toBe(bytes);
  expect(shell.act(open).kind).toBe("place-saved");
  expect(JSON.parse(readFileSync(file.path, "utf8"))).toEqual(current);
});

test("a current Places file round-trips unchanged", () => {
  const root = machine();
  const file = placesKind.in(root);
  mkdirSync(root.state);
  const bytes = JSON.stringify({ ...current, delivered: { notice: 4 }, seen: { notice: 3 } });
  writeFileSync(file.path, bytes);

  const shell = openShellState(root);
  expect(shell.read().Places.outcome).toMatchObject({ value: { places } });
  expect(shell.read().Runs.outcome).toMatchObject({
    value: { delivered: { notice: 4 }, seen: { notice: 3 } },
  });
  expect(
    shell.act({
      kind: "select-thread",
      reads: { Threads: shell.read().Threads.basis },
      thread: null,
    }).kind,
  ).toBe("committed");
  expect(readFileSync(file.path, "utf8")).toBe(bytes);
  expect(openShellState(root).read().Places.basis.incarnation).toBeGreaterThan(
    shell.read().Places.basis.incarnation,
  );
});

test("unreadable Places and incarnation files do not prevent startup", () => {
  const root = machine();
  const file = placesKind.in(root);
  mkdirSync(file.path, { recursive: true });
  mkdirSync(join(root.state, "shell-incarnation.json"));
  expect(read(file)).toMatchObject({ kind: "unavailable" });
  const shell = openShellState(root);
  expect(shell.read().Places.outcome).toMatchObject({
    kind: "failure",
    error: expect.stringContaining("saved tabs"),
  });
  expect(shell.read().Places.basis.incarnation).toBeGreaterThan(0);
});

test("malformed incarnation JSON is replaced with the new incarnation", () => {
  const root = machine();
  mkdirSync(root.state);
  const stamp = join(root.state, "shell-incarnation.json");
  writeFileSync(stamp, '{"incarnation":');
  const shell = openShellState(root);
  expect(JSON.parse(readFileSync(stamp, "utf8"))).toBe(shell.read().Places.basis.incarnation);
});

test("the Register persists delivery and opening separately across host restarts", () => {
  const root = machine();
  const shell = openShellState(root);
  shell.project({
    directory: [],
    delivery: { tray: false, looking: [] },
    rows: [
      {
        key: "notice",
        revision: 1,
        group: "waits",
        verb: "held",
        what: "Work",
        where: "",
        says: null,
        at: null,
        url: null,
        act: null,
        author: null,
        basis: null,
        target: null,
        threadId: null,
        delivery: "ask",
      },
    ],
  });
  const mark = (mark: "delivered" | "seen") =>
    shell.act({
      kind: "see",
      mark,
      reads: { Runs: shell.read().Runs.basis },
      items: [{ id: "notice", revision: 1, run: null }],
    }).kind;
  expect(mark("delivered")).toBe("committed");
  expect(openShellState(root).read().Runs.outcome).toEqual({
    kind: "success",
    value: { rows: [], delivered: { notice: 1 }, seen: {}, delivery: { tray: false, looking: [] } },
  });
  expect(mark("seen")).toBe("committed");
  expect(openShellState(root).read().Runs.outcome).toMatchObject({
    value: { delivered: { notice: 1 }, seen: { notice: 1 } },
  });
});

test("undecodable Places read as empty without changing the file", () => {
  const root = machine();
  const shell = openShellState(root);
  shell.act(open);
  const file = placesKind.in(root).path;
  const bytes = Buffer.from('{"places":"broken"}');
  writeFileSync(file, bytes);
  expect(openShellState(root).read().Places.outcome).toEqual({
    kind: "success",
    value: { places: [] },
  });
  expect(readFileSync(file)).toEqual(bytes);
  expect(existsSync(root.blobs)).toBe(false);
});

// Review probe (2026-12-01): run A acknowledged, then run B published as the chat's latest with an
// earlier end time. B must read unread and its acknowledgement must commit; one entry per chat,
// holding the furthest run by the engine's number for it.
test("a chat's read names its exact run; a later run with an earlier end is still unread", () => {
  const root = machine();
  const shell = openShellState(root);
  const chat = (run: string, ordinal: number, revision: number) =>
    shell.project({
      directory: [],
      delivery: { tray: false, looking: [] },
      rows: [
        {
          key: "thread:t",
          run: { id: run, ordinal },
          revision,
          group: "unread",
          verb: "done",
          what: "Chat",
          where: "codex",
          says: null,
          at: null,
          url: null,
          act: null,
          author: null,
          basis: null,
          target: null,
          threadId: "t",
          delivery: "terminal",
        },
      ],
    });
  const see = (run: string, revision: number) =>
    shell.act({
      kind: "see",
      mark: "seen",
      reads: { Runs: shell.read().Runs.basis },
      items: [{ id: "thread:t", revision, run }],
    });
  chat("run-a", 1, 200);
  expect(see("run-a", 200).kind).toBe("committed");
  expect(see("run-a", 200)).toMatchObject({ kind: "refused", reason: "stale-revision" });
  chat("run-b", 2, 100);
  const file = placesKind.in(root).path;
  const before = JSON.parse(readFileSync(file, "utf8"));
  expect(see("run-b", 100).kind).toBe("committed");
  // Through main's persist: the read mark patches its own field and nothing else.
  const after = JSON.parse(readFileSync(file, "utf8"));
  expect(
    Object.keys(after).filter((field) => !isDeepStrictEqual(after[field], before[field])),
  ).toEqual(["seen"]);
  expect(openShellState(root).read().Runs.outcome).toMatchObject({
    value: { seen: { "thread:t": { run: "run-b", ordinal: 2 } } },
  });
});
