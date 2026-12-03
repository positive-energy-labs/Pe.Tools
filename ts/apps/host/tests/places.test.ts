import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { stateTree } from "@pe/host-contracts/service-identity";
import { read, StateUnavailable } from "@pe/host-contracts/kinds";
import { noticesKind, openShellState, placesKind } from "../src/places.ts";
import type { ChatReplyView } from "../src/replies.ts";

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
  requestId: places[0]!.id,
  destination: { route: "fans", document: null, work: null },
} as const;

const current = {
  format: 2,
  places,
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
  expect(shell.read().Runs.outcome).toMatchObject({ value: { seen: {}, replies: [] } });

  expect(read(file)).toMatchObject({ kind: "missing" });
  expect(readFileSync(file.path, "utf8")).toBe(bytes);
  expect(shell.act({ ...open, ...shell.issuePlaceTicket() }).kind).toBe("place-saved");
  expect(JSON.parse(readFileSync(file.path, "utf8"))).toEqual({
    ...current,
    places: [{ ...places[0], at: expect.any(String) }],
  });
});

test("a current Places file round-trips unchanged", () => {
  const root = machine();
  const file = placesKind.in(root);
  mkdirSync(root.state);
  const bytes = JSON.stringify(current);
  writeFileSync(file.path, bytes);

  const shell = openShellState(root);
  expect(shell.read().Places.outcome).toMatchObject({ value: { places } });
  expect(shell.read().Runs.outcome).toMatchObject({ value: { seen: {}, replies: [] } });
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

test("startup prunes only the Places that no longer fit their declarations", () => {
  const root = machine();
  const file = placesKind.in(root);
  const surviving = { ...places[0]!, fields: { contextRadiusFt: 15, stage: "calc" } };
  const stored = { ...current, places: [surviving] };
  mkdirSync(root.state);
  writeFileSync(
    file.path,
    JSON.stringify({
      ...stored,
      places: [
        surviving,
        { ...places[0], id: "00000000-0000-4000-8000-000000000002", route: "withdrawn" },
        {
          ...places[0],
          id: "00000000-0000-4000-8000-000000000003",
          fields: { withdrawnField: true },
        },
      ],
    }),
  );
  const shell = openShellState(root);
  expect(shell.read().Places.outcome).toEqual({
    kind: "success",
    value: { places: [surviving] },
  });
  expect(JSON.parse(readFileSync(file.path, "utf8"))).toEqual(stored);
});

test("ticket replay refreshes the saved Places before returning a cached open", () => {
  const root = machine();
  const shell = openShellState(root);
  const request = { ...open, ...shell.issuePlaceTicket() };
  const receipt = shell.act(request);
  expect(receipt).toMatchObject({ kind: "place-saved", place: { id: open.requestId } });
  expect(shell.act(request)).toEqual(receipt);

  const file = placesKind.in(root);
  const external = { ...current, places: [] };
  const bytes = JSON.stringify(external);
  writeFileSync(file.path, bytes);
  // The ticket replay itself must refresh. A preceding read would hide an ordering bug.
  expect(shell.act(request)).toEqual({ kind: "refused", reason: "missing" });
  expect(readFileSync(file.path, "utf8")).toBe(bytes);
});

test("ticket replay surfaces an unavailable Places read ahead of its cached open", () => {
  const root = machine();
  const shell = openShellState(root);
  const request = { ...open, ...shell.issuePlaceTicket() };
  expect(shell.act(request)).toMatchObject({ kind: "place-saved" });
  const { path } = placesKind.in(root);
  rmSync(path);
  mkdirSync(path);
  expect(() => shell.act(request)).toThrow(StateUnavailable);
  expect(shell.read().Places.outcome).toMatchObject({ kind: "failure" });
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

test("a cleanup that cannot rewrite the Places file still starts with the valid rows", () => {
  const root = machine();
  const file = placesKind.in(root);
  mkdirSync(root.state);
  const bytes = JSON.stringify({
    ...current,
    places: [
      ...places,
      { ...places[0], id: "00000000-0000-4000-8000-000000000002", route: "withdrawn" },
    ],
  });
  writeFileSync(file.path, bytes);
  chmodSync(file.path, 0o444);
  try {
    expect(openShellState(root).read().Places.outcome).toMatchObject({ value: { places } });
    if (process.platform === "win32") expect(readFileSync(file.path, "utf8")).toBe(bytes);
  } finally {
    chmodSync(file.path, 0o644);
  }
});

test("an incomplete registry preserves a Place until its route registers", () => {
  const root = machine();
  const file = placesKind.in(root);
  const later = { ...places[0], route: "late-tool" };
  mkdirSync(root.state);
  writeFileSync(file.path, JSON.stringify({ ...current, places: [later] }));
  let ready = false;
  const shell = openShellState(root, () =>
    ready ? [{ key: later.route, address: "/late-tool", place: {} }] : [],
  );
  ready = true;
  expect(shell.read().Places.outcome).toMatchObject({ value: { places: [later] } });
  expect(
    shell.act({
      ...open,
      ...shell.issuePlaceTicket(),
      destination: { ...open.destination, route: later.route },
      requestId: "00000000-0000-4000-8000-000000000002",
    }),
  ).toMatchObject({ kind: "place-saved", place: later });
});

test("malformed incarnation JSON is replaced with the new incarnation", () => {
  const root = machine();
  mkdirSync(root.state);
  const stamp = join(root.state, "shell-incarnation.json");
  writeFileSync(stamp, '{"incarnation":');
  const shell = openShellState(root);
  expect(JSON.parse(readFileSync(stamp, "utf8"))).toBe(shell.read().Places.basis.incarnation);
});

test("fixed and backward clocks cannot repeat a host start, even with a read-only reading order", () => {
  const root = machine();
  mkdirSync(root.state);
  const stamp = join(root.state, "shell-incarnation.json");
  writeFileSync(stamp, "14");
  chmodSync(stamp, 0o444);
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    const shell = openShellState(root);
    const request = { ...open, ...shell.issuePlaceTicket() };
    expect(shell.act(request).kind).toBe("place-saved");
    shell.act({ kind: "close-place", reads: {}, id: open.requestId });
    const second = openShellState(root);
    clock.mockReturnValue(20);
    const third = openShellState(root);
    expect(new Set([shell.hostStart, second.hostStart, third.hostStart]).size).toBe(3);
    for (const restarted of [second, third]) {
      expect(restarted.act(request)).toEqual({ kind: "refused", reason: "open-expired" });
      expect(restarted.read().Places.outcome).toMatchObject({ value: { places: [] } });
    }
  } finally {
    clock.mockRestore();
    chmodSync(stamp, 0o666);
  }
});

test("undecodable Places read as empty without changing the file", () => {
  const root = machine();
  const shell = openShellState(root);
  shell.act({ ...open, ...shell.issuePlaceTicket() });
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

// Required: marks earlier builds saved beside the tabs (delivered and read, by run) are dropped
// without a crash or a migration, and the saved tabs beside them load as they were.
test("an old marks file loads with its tabs and no marks, and the next save drops them", () => {
  const root = machine();
  const file = placesKind.in(root);
  mkdirSync(root.state);
  const mark = { run: "u1", ordinal: 1 };
  writeFileSync(
    file.path,
    JSON.stringify({
      ...current,
      delivered: { "thread:t": mark, notice: 4 },
      seen: { "thread:t": mark, notice: 3 },
      disposition,
    }),
  );
  const shell = openShellState(root);
  expect(shell.read().Places.outcome).toEqual({ kind: "success", value: { places } });
  expect(shell.read().Runs.outcome).toMatchObject({ value: { seen: {}, replies: [] } });
  shell.project({
    rows: [],
    delivery: { tray: false, looking: [] },
    directory: [
      {
        id: "t",
        route: "chat",
        label: "Chat",
        context: "",
        state: "idle",
        revision: 0,
        url: "/chat?thread=t",
        reason: null,
      },
    ],
  });
  const select = { kind: "select-thread", thread: "t" } as const;
  expect(shell.act({ ...select, reads: { Threads: shell.read().Threads.basis } }).kind).toBe(
    "committed",
  );
  expect(JSON.parse(readFileSync(file.path, "utf8"))).toEqual({ ...current, selected: "t" });
});

const row = {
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
} as const;
const project = (shell: ReturnType<typeof openShellState>, chats?: ChatReplyView[]) =>
  shell.project({
    directory: [],
    delivery: { tray: false, looking: [] },
    rows: [row],
    ...(chats ? { chats } : {}),
  });
type Run = NonNullable<ChatReplyView["runs"]>[number];
const done = (id: string, ordinal: number, at = 100): Run => ({
  id,
  ordinal,
  reply: { at, says: `${id} done` },
});
const going = (id: string, ordinal: number): Run => ({ id, ordinal, reply: null });
/** Chat t as the engine holds it. A chat met with no runs complete takes every later reply. */
const chat = (...runs: Run[]): ChatReplyView[] => [
  { threadId: "t", what: "Size the risers", url: "/chat?thread=t", runs },
];
const unread = (shell: ReturnType<typeof openShellState>) =>
  (shell.read().Runs.outcome as { value: { replies: { run: string }[] } }).value.replies.map(
    ({ run }) => run,
  );
/** The chat's read number as the file holds it. */
const saved = (root: ReturnType<typeof machine>) => {
  const stored = read(noticesKind.in(root));
  if (stored.kind !== "ok") throw Error(`notices file is ${stored.kind}`);
  return stored.value.replies.t;
};
const readThrough = (shell: ReturnType<typeof openShellState>, through: number) =>
  shell.act({ kind: "read-replies", reads: {}, thread: "t", through });

test("a row's read revision persists apart from the saved tabs", () => {
  const root = machine();
  const shell = openShellState(root);
  project(shell);
  const see = () =>
    shell.act({
      kind: "see",
      reads: { Runs: shell.read().Runs.basis },
      items: [{ id: "notice", revision: 1 }],
    });
  expect(see().kind).toBe("committed");
  expect(see()).toMatchObject({ kind: "refused", reason: "stale-revision" });
  expect(existsSync(placesKind.in(root).path), "the saved tabs are not written").toBe(false);
  expect(openShellState(root).read().Runs.outcome).toMatchObject({
    value: { seen: { notice: 1 } },
  });
});

// A chat is one unread entry, its latest reply; reading it reads the chat through that run.
test("a chat's latest reply is its one unread entry, and reading it reads the chat", () => {
  const root = machine();
  const shell = openShellState(root);
  project(shell, chat());
  project(shell, chat(done("a", 1, 100), done("b", 2, 200)));
  expect(unread(shell)).toEqual(["b"]);
  expect(shell.read().Runs.outcome).toMatchObject({
    value: {
      unreadChats: 1,
      replies: [{ threadId: "t", run: "b", ordinal: 2, what: "Size the risers", says: "b done" }],
    },
  });
  expect(readThrough(shell, 2).kind).toBe("committed");
  expect(unread(shell)).toEqual([]);
  expect(saved(root)).toBe(2);
  const frames = shell.read().Runs.basis;
  expect(readThrough(shell, 1).kind).toBe("committed");
  expect(shell.read().Runs.basis, "already read that far: nothing committed").toEqual(frames);
  project(shell, chat(done("a", 1), done("b", 2), done("c", 3)));
  expect(unread(shell)).toEqual(["c"]);
});

// Required: a surface closed mid-notice loses nothing; the reply is still unread after a restart,
// and a projection that cannot see the chat leaves it alone.
test("an unread reply survives a host restart and projections that omit its chat", () => {
  const root = machine();
  const first = openShellState(root);
  project(first, chat());
  project(first, chat(done("a", 1)));
  const restarted = openShellState(root);
  project(restarted, chat(done("a", 1)));
  expect(unread(restarted)).toEqual(["a"]);
  project(restarted);
  expect(unread(restarted)).toEqual(["a"]);
});

// A run in flight when the host first meets a chat has the highest number (T3 runs a chat's runs
// one at a time), so the first sight reads through the completed history and the run joins later.
test("a chat's history stays read at first sight, and a run then in flight joins after a restart", () => {
  const root = machine();
  project(openShellState(root), chat(done("old", 1), going("new", 2)));
  expect(saved(root)).toBe(1);
  const restarted = openShellState(root);
  project(restarted, chat(done("old", 1), going("new", 2)));
  expect(unread(restarted)).toEqual([]);
  project(restarted, chat(done("old", 1), done("new", 2)));
  expect(unread(restarted)).toEqual(["new"]);
});

// A rolled-back run is simply no longer the latest; the reply before it is unread only if unread.
test("a rolled-back reply stops being unread, and the one before it shows only if unread", () => {
  const shell = openShellState(machine());
  project(shell, chat());
  project(shell, chat(done("a", 1), done("b", 2)));
  project(shell, chat(done("a", 1)));
  expect(unread(shell)).toEqual(["a"]);
  expect(readThrough(shell, 1).kind).toBe("committed");
  project(shell, chat(done("a", 1), done("b", 2)));
  project(shell, chat(done("a", 1)));
  expect(unread(shell)).toEqual([]);
});

// Review (bb09bfa2): with the file read-only, a rolled-back reply came back: each reload merged the
// stale file into memory and the retry saved it. The file is now read once, at start; memory owns
// the read state and the file only follows it.
test("an unwritable notices file never feeds back: memory owns read state and the file follows", () => {
  const root = machine();
  const shell = openShellState(root);
  project(shell, chat());
  const file = noticesKind.in(root).path;
  const locked = process.platform === "win32" ? [file] : [file, root.state];
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const path of locked) chmodSync(path, path === file ? 0o444 : 0o555);
  try {
    expect(() => project(shell, chat(done("a", 1), done("b", 2)))).not.toThrow();
    expect(readThrough(shell, 1).kind).toBe("committed");
    project(shell, chat(done("a", 1)));
    expect(unread(shell)).toEqual([]);
    expect(saved(root), "the file still holds the first sight").toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    for (const path of locked) chmodSync(path, path === file ? 0o644 : 0o755);
    warn.mockRestore();
  }
  expect(unread(shell)).toEqual([]);
  expect(saved(root)).toBe(1);
  // Another writer's file is never read back while the host runs.
  writeFileSync(file, JSON.stringify({ seen: {}, replies: { t: 0 } }));
  project(shell, chat(done("a", 1)));
  expect(unread(shell)).toEqual([]);
});
