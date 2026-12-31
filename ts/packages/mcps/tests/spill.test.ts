import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { capResultText, readSpill } from "../src/shared/spill.ts";

const spill = (value: unknown, owner?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "pe-spill-"));
  const text = capResultText("run", value, JSON.stringify(value), owner ? { dir, owner } : dir);
  return {
    dir,
    parsed: JSON.parse(text) as {
      spilled: boolean;
      spillId: string;
      path: string;
      chars: number;
      note: string;
      keys?: string;
      head: string;
    },
  };
};

test("a spilled answer names what the file holds before the reader opens it", () => {
  const value = {
    key: "route:fans",
    result: { revision: 24, doc: { flows: "x".repeat(30_000) }, graph: {} },
    rows: [{ id: 1, label: "a" }, { id: 2 }],
    ok: true,
  };
  const { parsed } = spill(value);
  expect(parsed.keys).toBe("key, result {revision, doc, graph}, rows [2] {id, label}, ok");
  expect(parsed.keys!.length + parsed.head.length).toBeLessThanOrEqual(1_500);
  expect(parsed.note).toContain(parsed.spillId);
  expect(JSON.parse(readFileSync(parsed.path, "utf8"))).toEqual(value);
});

test("an answer with thousands of keys still leaves room for its first lines", () => {
  const { parsed } = spill(
    Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`element-${i}`, i])),
  );
  expect(parsed.keys).toMatch(/^element-0, element-1, /);
  expect(parsed.head).toContain('"element-0": 0');
  expect(parsed.keys!.length + parsed.head.length).toBeLessThanOrEqual(1_500);
  expect(spill("line\n".repeat(6_000)).parsed.keys).toBeUndefined();
});

test("readSpill retrieves a 60,000-character quote-heavy spill whole without re-spilling and enforces ownership", () => {
  const raw = `BEGIN_${'a"b\\c\n'.repeat(10_500)}_END`;
  expect(raw.length).toBeGreaterThan(60_000);
  const { dir, parsed } = spill(raw, "device:remote-a");
  expect(parsed.chars).toBe(raw.length);

  let offset = 0;
  let joined = "";
  let chunks = 0;
  for (;;) {
    const part = readSpill({
      id: parsed.spillId,
      offset,
      limit: 16_000,
      owner: "device:remote-a",
      dir,
    });
    expect("isError" in part).toBe(false);
    if ("isError" in part || !("done" in part)) throw Error("Expected spill chunk");
    expect(JSON.stringify(part).length).toBeLessThanOrEqual(20_000);
    joined += part.content;
    chunks++;
    if (part.done) break;
    offset = part.nextOffset!;
  }
  expect(chunks).toBeGreaterThanOrEqual(4);
  expect(joined).toBe(raw);

  const found = readSpill({ id: parsed.spillId, match: "_END", owner: "device:remote-a", dir });
  expect("matches" in found && found.totalMatches).toBe(1);

  const denied = readSpill({ id: parsed.spillId, owner: "device:remote-b", dir });
  expect(denied).toMatchObject({ isError: true });

  const traversal = readSpill({ id: "../secret.json", owner: "local", dir });
  expect(traversal).toMatchObject({ isError: true });
});
