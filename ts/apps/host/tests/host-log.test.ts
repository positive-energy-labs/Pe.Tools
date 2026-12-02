import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { afterEach, expect, test } from "vite-plus/test";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentKeySchema, type HostEvent } from "@pe/agent-contracts";
import { HostLog } from "../src/host-log.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const dir = () => {
  const path = mkdtempSync(join(tmpdir(), "pe-host-log-"));
  dirs.push(path);
  return path;
};
const opened = (lifetime: number): HostEvent => ({
  kind: "document-lifecycle",
  action: "document-opened",
  document: documentKeySchema.parse("doc"),
  next: null,
  lifetime: String(lifetime),
});

test("retention drops whole old segments; a cursor below the floor reads as a gap", () => {
  const path = dir();
  const log = new HostLog(stateFixture(path), Date.now, {
    segmentBytes: 400,
    segments: 2,
    entryBytes: 4096,
  });
  for (let seq = 1; seq <= 40; seq++) log.append(opened(seq));
  expect(readdirSync(path).length).toBeLessThanOrEqual(2);
  expect(log.floor).toBeGreaterThan(1);
  const stale = log.read(0);
  expect(stale.gap).toBe(true);
  expect(stale.entries[0]!.id).toBe(log.floor);
  expect(stale.entries.at(-1)!.id).toBe(40);
  expect(log.read(log.floor - 1).gap).toBe(false);
  expect(
    new HostLog(stateFixture(path), Date.now, { segmentBytes: 400, segments: 2, entryBytes: 4096 })
      .last,
  ).toBe(40);
});

test("a torn middle and final row leave good history and recording continues", async () => {
  const path = dir();
  const log = new HostLog(stateFixture(path), Date.now);
  log.append(opened(1));
  const { appendFileSync } = await import("node:fs");
  const file = join(path, readdirSync(path)[0]!);
  appendFileSync(file, '{"broken":\n');
  log.append(opened(2));
  appendFileSync(file, '{"id":3,"at":"2026');
  const reopened = new HostLog(stateFixture(path), Date.now);
  expect(reopened.last).toBe(2);
  expect(reopened.read(0).gap).toBe(true);
  expect(reopened.read(0).entries.map((e) => e.id)).toEqual([1, 2]);
  reopened.append(opened(3));
  expect(new HostLog(stateFixture(path), Date.now).read(0).entries.map((e) => e.id)).toEqual([
    1, 2, 3,
  ]);
});

test("a retired conversation row is skipped without reusing its host log id", async () => {
  const path = dir();
  const log = new HostLog(stateFixture(path), Date.now);
  const { at } = log.append(opened(1));
  const { appendFileSync } = await import("node:fs");
  const legacy = {
    id: 2,
    at,
    event: {
      kind: "thread",
      thread: "a",
      event: { seq: 2, at, kind: "title_changed", title: "old" },
    },
  };
  appendFileSync(join(path, readdirSync(path)[0]!), JSON.stringify(legacy) + "\n");
  const reopened = new HostLog(stateFixture(path), Date.now);
  expect(reopened.read(0).gap).toBe(true);
  expect(reopened.read(0).entries.map((e) => e.id)).toEqual([1]);
  expect(reopened.append(opened(3)).id).toBe(3);
});

test("a warm writer allocates after the cursor restored on disk", () => {
  const path = dir();
  const log = new HostLog(stateFixture(path), Date.now);
  const first = log.append(opened(1));
  const file = join(path, readdirSync(path)[0]!);
  const restored = { ...first, id: 40, event: { ...opened(40), lifetime: "x".repeat(5000) } };
  writeFileSync(
    file,
    [first, restored].map((row) => JSON.stringify(row)).join("\n") + "\n" + "{".repeat(5000),
  );
  expect(log.append(opened(41)).id).toBe(41);
  expect(log.read(0).entries.map(({ id }) => id)).toEqual([1, 40, 41]);
});
