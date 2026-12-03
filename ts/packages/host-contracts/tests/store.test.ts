import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { stateTree } from "../src/service-identity.ts";
import {
  appendLine,
  createStateCache,
  fenceKind,
  StateRejected,
  homeKind,
  read,
  readAsync,
  readState,
  readLines,
  sha256Hex,
  stateKind,
  stateLog,
  writeHome,
  updateState,
} from "../src/kinds.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: vi.fn(fs.readFileSync),
    renameSync: vi.fn(fs.renameSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});
const schema = z.strictObject({ name: z.string() });
const valueKind = stateKind({
  schema,
  place: (_name: string) => "Work for /pipes",
  segments: (name: string) => [name],
});
const textKind = stateKind({
  schema: z.string(),
  parse: (text) => text,
  place: (_name: string) => "State",
  segments: (name: string) => [name],
});
const authoredKind = homeKind({
  schema,
  place: () => "Pod a",
  segments: () => ["Pods", "a", "pod.json"],
});
const eventsKind = stateLog({
  schema: z.strictObject({ id: z.number() }),
  place: () => "Capture receipts",
  segments: () => ["log", "receipts.jsonl"],
});

let root: string;
let machine: ReturnType<typeof stateTree>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pe-store-"));
  machine = stateTree(root);
  mkdirSync(machine.state, { recursive: true });
  vi.mocked(renameSync).mockClear();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const value = () => valueKind.in(machine, "work.json");
const home = () => authoredKind.in(machine.home({ root: join(root, "home"), tier: "user" }));
const blob = (bytes: string) => join(machine.blobs, "sha256", sha256Hex(bytes));
const seed = (file: { path: string }, bytes: string) => {
  mkdirSync(join(file.path, ".."), { recursive: true });
  writeFileSync(file.path, bytes);
};

test("atomic state writes replace complete bytes and leave no staging file", () => {
  const file = textKind.in(machine, "state.json");
  updateState(
    file,
    () => "one",
    (bytes) => bytes,
  );
  updateState(
    file,
    () => new TextEncoder().encode("two"),
    (bytes) => bytes,
  );
  expect(readFileSync(file.path, "utf8")).toBe("two");
  expect(readdirSync(machine.state)).toEqual(["state.json"]);
});
test.each(["EPERM", "EBUSY", "EACCES"])("a transient %s is retried", (code) => {
  const file = textKind.in(machine, "state.json");
  updateState(
    file,
    () => "one",
    (bytes) => bytes,
  );
  vi.mocked(renameSync).mockClear();
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw Object.assign(Error("held"), { code });
  });
  updateState(
    file,
    () => "two",
    (bytes) => bytes,
  );
  expect(renameSync).toHaveBeenCalledTimes(2);
  expect(readFileSync(file.path, "utf8")).toBe("two");
});
test("a partial write removes its staging file and keeps the original", () => {
  const file = textKind.in(machine, "state.json");
  updateState(
    file,
    () => "original",
    (bytes) => bytes,
  );
  vi.mocked(writeFileSync).mockImplementationOnce((target, bytes) => {
    if (typeof target !== "number") throw Error("Expected the kernel's open staging descriptor");
    writeSync(target, String(bytes).slice(0, 2));
    throw Error("partial");
  });
  expect(() =>
    updateState(
      file,
      () => "candidate",
      (bytes) => bytes,
    ),
  ).toThrow("partial");
  expect(readFileSync(file.path, "utf8")).toBe("original");
  expect(readdirSync(machine.state)).toEqual(["state.json"]);
});
test("a persistent hold is bounded and keeps the original", () => {
  const file = textKind.in(machine, "state.json");
  updateState(
    file,
    () => "original",
    (bytes) => bytes,
  );
  vi.mocked(renameSync).mockClear();
  const real = vi.mocked(renameSync).getMockImplementation()!;
  vi.mocked(renameSync).mockImplementation(() => {
    throw Object.assign(Error("held"), { code: "EPERM" });
  });
  try {
    expect(() =>
      updateState(
        file,
        () => "candidate",
        (bytes) => bytes,
      ),
    ).toThrow("held");
    expect(renameSync).toHaveBeenCalledTimes(6);
  } finally {
    vi.mocked(renameSync).mockImplementation(real);
  }
  expect(readFileSync(file.path, "utf8")).toBe("original");
  expect(readdirSync(machine.state)).toEqual(["state.json"]);
});
test("home writes refuse a changed or missing basis without making a blob", () => {
  const file = home();
  expect(writeHome(file, "mine", sha256Hex("was"))).toEqual({
    ok: false,
    kind: "conflict",
    actualSha256: null,
  });
  seed(file, "theirs");
  expect(writeHome(file, "mine", sha256Hex("was"))).toEqual({
    ok: false,
    kind: "conflict",
    actualSha256: sha256Hex("theirs"),
  });
  expect(readFileSync(file.path, "utf8")).toBe("theirs");
  expect(existsSync(machine.blobs)).toBe(false);
});
test("a new home file is exclusive, and an overwrite names and keeps prior bytes", () => {
  const file = home();
  expect(writeHome(file, "first", null)).toMatchObject({
    ok: true,
    priorSha256: null,
    priorBlob: null,
  });
  expect(writeHome(file, "second", null)).toMatchObject({ ok: false, kind: "conflict" });
  expect(writeHome(file, "next", sha256Hex("first"))).toMatchObject({
    ok: true,
    priorSha256: sha256Hex("first"),
    priorBlob: blob("first"),
  });
  expect(readFileSync(blob("first"), "utf8")).toBe("first");
  expect(readFileSync(file.path, "utf8")).toBe("next");
});
test("a torn prior-byte blob is repaired before an overwrite", () => {
  const file = home();
  seed(file, "prior");
  seed({ path: blob("prior") }, "pri");
  expect(writeHome(file, "next", sha256Hex("prior")).ok).toBe(true);
  expect(readFileSync(blob("prior"), "utf8")).toBe("prior");
});
test("a missing file is missing, and a BOM file decodes with its own hash", () => {
  const file = value();
  expect(read(file)).toEqual({ kind: "missing" });
  seed(file, '\uFEFF{"name":"a"}');
  expect(read(file)).toEqual({
    kind: "ok",
    value: { name: "a" },
    sha256: sha256Hex(readFileSync(file.path)),
  });
});
test.each(["{ not json", '{"name":1}'])("authored bytes %s are refused and kept", (bytes) => {
  const file = home();
  seed(file, bytes);
  expect(read(file)).toMatchObject({ kind: "kept" });
  expect(read(file)).toMatchObject({ kind: "kept" });
  expect(readFileSync(file.path, "utf8")).toBe(bytes);
});
test("a kind can decode a format other than one JSON value", () => {
  const kind = stateKind({
    schema: z.array(schema),
    place: () => "Rows",
    segments: () => ["rows.jsonl"],
    parse: (text) =>
      text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  });
  const file = kind.in(machine);
  seed(file, '{"name":"a"}\n{"name":"b"}\n');
  expect(read(file)).toMatchObject({ kind: "ok", value: [{ name: "a" }, { name: "b" }] });
});
test.each(["", "{ torn", '{"name":1}'])(
  "state %j reads as absent and keeps rejected bytes until a save",
  (bytes) => {
    const file = stateKind({
      schema,
      place: () => "Value",
      segments: () => ["value.json"],
      empty: () => ({ name: "" }),
    }).in(machine);
    seed(file, bytes);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(read(file)).toMatchObject({ kind: "missing" });
      expect(readFileSync(file.path, "utf8")).toBe(bytes);
      expect(read(file)).toMatchObject({ kind: "missing" });
      updateState(file, (current) => ({ name: current!.name + "saved" }));
      expect(read(file)).toMatchObject({ kind: "ok", value: { name: "saved" } });
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(file.path));
      expect(existsSync(machine.blobs)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  },
);

test("an I/O failure leaves a directory and its children in place", () => {
  const folder = valueKind.in(machine, "folder");
  const child = join(folder.path, "child.json");
  seed({ path: child }, "keep");
  expect(read(folder)).toMatchObject({ kind: "unavailable" });
  expect(readFileSync(child, "utf8")).toBe("keep");
});

test("a denied read neither decodes nor replaces valid state, including through the write door", () => {
  const file = value();
  seed(file, '{"name":"unchanged"}');
  const decode = vi.fn(() => ({ name: "unexpected" }));
  const real = vi.mocked(readFileSync).getMockImplementation()!;
  vi.mocked(readFileSync).mockImplementation(() => {
    throw Object.assign(Error("unreadable"), { code: "EACCES" });
  });
  try {
    expect(readState(file.path, decode)).toMatchObject({ kind: "unavailable" });
    expect(decode).not.toHaveBeenCalled();
    expect(() => updateState(file, () => ({ name: "must not write" }))).toThrow("unavailable");
  } finally {
    vi.mocked(readFileSync).mockImplementation(real);
  }
  expect(readFileSync(file.path, "utf8")).toBe('{"name":"unchanged"}');
  updateState(file, (current) => ({ name: current!.name + " then saved" }));
  expect(read(file)).toMatchObject({ kind: "ok", value: { name: "unchanged then saved" } });
});

test("a missing log is missing, and whole lines list in order", () => {
  const log = eventsKind.in(machine);
  expect(readLines(log)).toEqual({ kind: "missing" });
  appendLine(log, { id: 1 });
  appendLine(log, { id: 2 });
  expect(readLines(log)).toEqual({ kind: "ok", values: [{ id: 1 }, { id: 2 }] });
});
test("a log with no valid rows remains unchanged and accepts the next append", () => {
  const log = eventsKind.in(machine);
  seed(log, '{"id":"wrong"}\n{"torn":');
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(readLines(log)).toEqual({ kind: "missing" });
    expect(readFileSync(log.path, "utf8")).toBe('{"id":"wrong"}\n{"torn":');
    expect(readLines(log)).toEqual({ kind: "missing" });
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(log.path));
    appendLine(log, { id: 3 });
    expect(readLines(log)).toEqual({ kind: "ok", values: [{ id: 3 }] });
  } finally {
    warn.mockRestore();
  }
});

test("a torn middle and final row keep good IDs and allow a later append", () => {
  const log = eventsKind.in(machine);
  seed(log, '{"id":1}\n{"torn":\n{"id":5}\n{"id":');
  expect(readLines(log)).toEqual({ kind: "ok", values: [{ id: 1 }, { id: 5 }] });
  appendLine(log, { id: 6 });
  expect(readLines(log)).toEqual({
    kind: "ok",
    values: [{ id: 1 }, { id: 5 }, { id: 6 }],
  });
});

test("a cache reuses only a decoded projection of identical content", async () => {
  const file = fenceKind({ schema, place: () => "witness", segments: () => ["fence.json"] }).in(
    machine,
  );
  const project = vi.fn((value) => value.name);
  const cache = createStateCache(file, project);
  expect(cache.read()).toEqual({ kind: "missing" });
  seed(file, '{"name":"old"}');
  expect(cache.read()).toEqual({ kind: "ok", value: "old" });
  expect(await cache.readAsync()).toEqual({ kind: "ok", value: "old" });
  expect(project).toHaveBeenCalledTimes(1);
  seed(file, "{torn");
  expect(cache.read()).toMatchObject({ kind: "unavailable", error: expect.any(StateRejected) });
  seed(file, '{"name":"new"}');
  expect(await cache.readAsync()).toEqual({ kind: "ok", value: "new" });
  expect(project).toHaveBeenCalledTimes(2);
});

// Verifier finding (fb7a6124): the async reader loaded a bounded kind's whole file and only then
// compared its size. A kind that declares a limit reads through the one bounded handle read.
test("a bounded kind's async read never loads the whole file", async () => {
  const bounded = stateKind({
    schema: z.string(),
    parse: (text) => text,
    place: () => "State",
    segments: () => ["bounded.txt"],
    maxBytes: 8,
  });
  const file = bounded.in(machine);
  seed(file, "123456789");
  vi.mocked(readFile).mockClear();
  vi.mocked(readFileSync).mockClear();
  expect(await readAsync(file)).toMatchObject({ kind: "unavailable" });
  expect(readFile).not.toHaveBeenCalled();
  expect(readFileSync).not.toHaveBeenCalled();
  seed(file, "12345678");
  expect(await readAsync(file)).toMatchObject({ kind: "ok", value: "12345678" });
});
