import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { capResultText } from "../src/shared/spill.ts";

const spill = (value: unknown) => {
  const dir = mkdtempSync(join(tmpdir(), "pe-spill-"));
  const text = capResultText("pe_read", value, JSON.stringify(value), dir);
  return JSON.parse(text) as { path: string; keys?: string; head: string };
};

test("a spilled answer names what the file holds before the reader opens it", () => {
  const value = {
    key: "route:fans",
    result: { revision: 24, doc: { flows: "x".repeat(30_000) }, graph: {} },
    rows: [{ id: 1, label: "a" }, { id: 2 }],
    ok: true,
  };
  const { path, keys, head } = spill(value);
  expect(keys).toBe("key, result {revision, doc, graph}, rows [2] {id, label}, ok");
  expect(keys!.length + head.length).toBeLessThanOrEqual(1_500);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(value);
});

test("an answer with thousands of keys still leaves room for its first lines", () => {
  const { keys, head } = spill(
    Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`element-${i}`, i])),
  );
  expect(keys).toMatch(/^element-0, element-1, /);
  expect(head).toContain('"element-0": 0');
  expect(keys!.length + head.length).toBeLessThanOrEqual(1_500);
  expect(spill("line\n".repeat(6_000)).keys).toBeUndefined();
});
