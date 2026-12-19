/**
 * J5 · The sync importer trusts Revit's receipt only as far as the bytes prove it, and one bad spool
 * file never stalls another sync. Zero mocks: real spool folder, real `pe.db`, real CAS, restarts as
 * fresh host lifetimes over the same files (`sync-spool-fixtures.ts`).
 */
import { sha256Hex } from "@pe/host-core";
import { createCasStore } from "@pe/host-internal/cas";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, test } from "vite-plus/test";
import { contentIdOf, decodeDigest, type ElementVersionDigest } from "../src/sync-digest.ts";
import { importSyncSpool } from "../src/sync-handoff.ts";
import { listSyncOccurrences } from "../src/sync-store.ts";
import {
  basis,
  digestOf,
  fresh,
  landCapture,
  lifetime,
  local1,
  local2,
  spool,
  wall,
} from "./sync-spool-fixtures.ts";

/** Sorts before every `randomUUID()` the fixtures mint, so it is scanned first. */
const FIRST = "00000000-0000-4000-8000-000000000001";
const at = "2026-12-16T10:00:00.000Z";

/** The capture outcome Revit writes for these exact bytes (C# `SyncDigestStore`). */
const receiptOf = (bytes: Uint8Array, digest: ElementVersionDigest) => ({
  outcome: "captured",
  scope: digest.scope,
  contentId: contentIdOf(digest),
  sha256: sha256Hex(bytes),
  sizeBytes: bytes.byteLength,
  rows: digest.rows.length,
  collectMs: 12,
});
/** One occurrence whose digest file holds `bytes` and whose capture file says `capture`. */
const spoolWith = (root: string, revision: number, bytes: Uint8Array, capture: object) => {
  const id = spool(root, { at, after: basis(revision), capture: null });
  writeFileSync(join(root, `${id}.digest.json.gz`), bytes);
  writeFileSync(
    join(root, `${id}.capture.json`),
    JSON.stringify({ id, schema: "pe.sync-capture/1", ...capture }),
  );
  return id;
};
const rowOf = async (root: string, id: string) =>
  (await lifetime(root, listSyncOccurrences(local1))).find((r) => r.id === id)!;

test("bytes that contradict Revit's receipt are a dated failed capture and never reach the CAS", async () => {
  const { root, spoolRoot } = fresh();
  const cas = createCasStore(root);
  const digest = digestOf([wall(0)], 7);
  const bytes = gzipSync(JSON.stringify(digest));
  // One bit of the gzip header's mtime: same length, same decoded inventory, different SHA-256.
  const flipped = Uint8Array.from(bytes);
  flipped[4]! ^= 0x01;
  expect([flipped.byteLength, contentIdOf(decodeDigest(flipped))]).toEqual([
    bytes.byteLength,
    contentIdOf(digest),
  ]);
  expect(sha256Hex(flipped)).not.toBe(sha256Hex(bytes));
  const altered = spoolWith(spoolRoot, 4, flipped, receiptOf(bytes, digest));

  // Decoded identity that is not the occurrence's After document or Source.
  const foreignSource = { ...digest, source: "doc:another-central" };
  const foreignBytes = gzipSync(JSON.stringify(foreignSource));
  const otherSource = spoolWith(spoolRoot, 5, foreignBytes, receiptOf(foreignBytes, foreignSource));
  const foreignKey = { ...digest, documentKey: local2 };
  const keyBytes = gzipSync(JSON.stringify(foreignKey));
  const otherKey = spoolWith(spoolRoot, 6, keyBytes, receiptOf(keyBytes, foreignKey));

  // Outcome and digest fields that disagree with each other.
  const { contentId: _, ...noContentId } = receiptOf(bytes, digest);
  const unnamed = spoolWith(spoolRoot, 7, bytes, noContentId);
  const skippedWithBytes = spoolWith(spoolRoot, 8, bytes, {
    ...receiptOf(bytes, digest),
    outcome: "skipped",
  });
  // The control: Revit's exact receipt for the exact bytes still retains its capture.
  const honest = spoolWith(spoolRoot, 9, bytes, receiptOf(bytes, digest));

  const report = await lifetime(root, importSyncSpool(spoolRoot));
  expect(report.imported).toHaveLength(6);
  expect(readdirSync(spoolRoot)).toEqual([]);
  const refusals: Array<[string, RegExp]> = [
    [altered, new RegExp(`hash to ${sha256Hex(flipped)}.*says ${sha256Hex(bytes)}`)],
    [otherSource, /Source doc:another-central.*doc:central-local-1/],
    [otherKey, /document doc:central-local-2.*doc:central-local-1/],
    [unnamed, /captured outcome is missing contentId/],
    [skippedWithBytes, /skipped outcome names digest fields/],
  ];
  for (const [id, reason] of refusals) {
    const row = await rowOf(root, id);
    expect([row.capture.outcome, row.capture.blob, row.capture.contentId], id).toEqual([
      "failed",
      null,
      null,
    ]);
    expect(row.capture.reason).toMatch(reason);
  }
  expect(cas.has(sha256Hex(flipped))).toBe(false);
  expect(cas.has(sha256Hex(foreignBytes))).toBe(false);
  expect(cas.has(sha256Hex(keyBytes))).toBe(false);
  const control = await rowOf(root, honest);
  expect([control.capture.outcome, control.capture.blob?.sha256]).toEqual([
    "captured",
    sha256Hex(bytes),
  ]);
  rmSync(root, { recursive: true, force: true });
});

test("malformed occurrence JSON first in the spool is set aside; later syncs import now and after restart", async () => {
  const { root, spoolRoot } = fresh();
  mkdirSync(spoolRoot, { recursive: true });
  const bad = `${FIRST}.sync.json`;
  writeFileSync(join(spoolRoot, bad), '{"id": "truncated');
  const valid = spool(spoolRoot, { at, after: basis(4), digest: digestOf([wall(0)], 7) });

  const report = await lifetime(root, importSyncSpool(spoolRoot));
  expect(report.imported).toEqual([valid]);
  expect(report.rejected).toEqual([{ file: bad, reason: expect.stringMatching(/JSON/) }]);
  // Preserved for the operator, out of the top level Revit counts against its admission cap.
  expect(readdirSync(spoolRoot)).toEqual(["rejected"]);
  expect(existsSync(join(spoolRoot, "rejected", bad))).toBe(true);

  // A restarted host: the set-aside file never stalls the next sync.
  const later = spool(spoolRoot, { at, after: basis(5), digest: digestOf([wall(3)], 8) });
  const again = await lifetime(root, importSyncSpool(spoolRoot));
  expect([again.imported, again.rejected]).toEqual([[later], []]);
  expect((await lifetime(root, listSyncOccurrences(local1))).map((r) => r.id).sort()).toEqual(
    [valid, later].sort(),
  );
  rmSync(root, { recursive: true, force: true });
});

test("malformed capture JSON commits that sync as failed without a blob; the next sync still imports", async () => {
  const { root, spoolRoot } = fresh();
  const broken = spool(spoolRoot, { at, after: basis(4), capture: null, id: FIRST });
  writeFileSync(join(spoolRoot, `${broken}.capture.json`), "{ not json");
  const valid = spool(spoolRoot, { at, after: basis(5), digest: digestOf([wall(0)], 7) });

  const report = await lifetime(root, importSyncSpool(spoolRoot));
  expect(report.imported).toEqual([broken, valid]);
  expect(readdirSync(spoolRoot)).toEqual([]);
  // Restarted: both rows stand, the failure dated by its own sync, and nothing imports twice.
  expect((await lifetime(root, importSyncSpool(spoolRoot))).imported).toEqual([]);
  const failed = await rowOf(root, broken);
  expect([failed.capture.outcome, failed.capture.reason, failed.capture.blob]).toEqual([
    "failed",
    "The capture outcome file is unreadable.",
    null,
  ]);
  expect((await rowOf(root, valid)).capture.outcome).toBe("captured");
  rmSync(root, { recursive: true, force: true });
});

test("an I/O failure is not malformed JSON: the file stays in place, unimported, and reads on a later scan", async () => {
  const { root, spoolRoot } = fresh();
  // A directory where Revit's file should be: reading it fails with EISDIR, not a parse error.
  const blocked = `${FIRST}.sync.json`;
  mkdirSync(join(spoolRoot, blocked), { recursive: true });
  const capturePending = spool(spoolRoot, { at, after: basis(3), capture: null });
  mkdirSync(join(spoolRoot, `${capturePending}.capture.json`));
  const valid = spool(spoolRoot, { at, after: basis(4), digest: digestOf([wall(0)], 7) });

  const report = await lifetime(root, importSyncSpool(spoolRoot));
  expect(report.imported).toEqual([valid]);
  expect(report.rejected).toEqual([]);
  expect(report.unreadable.map((u) => [u.file, /EISDIR/.test(u.reason)]).sort()).toEqual(
    [
      [blocked, true],
      [`${capturePending}.capture.json`, true],
    ].sort(),
  );
  expect(existsSync(join(spoolRoot, "rejected"))).toBe(false);
  expect(existsSync(join(spoolRoot, `${capturePending}.sync.json`))).toBe(true);
  expect((await lifetime(root, listSyncOccurrences(local1))).map((r) => r.id)).toEqual([valid]);

  // The fault clears; the next scan imports the sync it held back, with its real capture.
  rmSync(join(spoolRoot, blocked), { recursive: true });
  rmSync(join(spoolRoot, `${capturePending}.capture.json`), { recursive: true });
  writeFileSync(
    join(spoolRoot, `${capturePending}.capture.json`),
    JSON.stringify({ id: capturePending, outcome: "unworkshared", schema: "pe.sync-capture/1" }),
  );
  const healed = await lifetime(root, importSyncSpool(spoolRoot));
  expect([healed.imported, healed.unreadable]).toEqual([[capturePending], []]);
  expect((await rowOf(root, capturePending)).capture.outcome).toBe("unworkshared");
  rmSync(root, { recursive: true, force: true });
});

test("FE #2: every malformed occurrence shape ahead of a valid sync is set aside with its siblings", async () => {
  const { root, spoolRoot } = fresh();
  const cas = createCasStore(root);
  mkdirSync(spoolRoot, { recursive: true });
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const occurrence = (n: string) => join(spoolRoot, `${n}.sync.json`);
  // 1. Truncated JSON whose capture and digest already landed beside it.
  writeFileSync(occurrence(id(1)), '{"id": "trunc');
  landCapture(spoolRoot, id(1), digestOf([wall(0)], 3));
  const siblingBytes = readFileSync(join(spoolRoot, `${id(1)}.digest.json.gz`));
  // 2. JSON, but not an occurrence.
  writeFileSync(occurrence(id(2)), JSON.stringify({ id: id(2), schema: "pe.sync-occurrence/1" }));
  // 3. A whole occurrence filed under another id's name.
  spool(spoolRoot, { at, after: basis(4), id: id(3), digest: digestOf([wall(1)], 4) });
  const misnamed = JSON.parse(readFileSync(occurrence(id(3)), "utf8"));
  writeFileSync(occurrence(id(3)), JSON.stringify({ ...misnamed, id: id(9) }));
  // 4. An occurrence dated with no instant at all.
  spool(spoolRoot, { at: "yesterday", after: basis(5), id: id(4), digest: digestOf([wall(2)], 5) });
  const valid = spool(spoolRoot, { at, after: basis(6), digest: digestOf([wall(3)], 6) });

  const report = await lifetime(root, importSyncSpool(spoolRoot));
  expect(report.imported).toEqual([valid]);
  const siblings = (n: string) =>
    [".sync.json", ".capture.json", ".digest.json.gz"].map((suffix) => `${n}${suffix}`);
  const setAside = [
    ...siblings(id(1)),
    `${id(2)}.sync.json`,
    ...siblings(id(3)),
    ...siblings(id(4)),
  ].sort();
  expect(report.rejected.map((r) => r.file).sort()).toEqual(setAside);
  const reasons = Object.fromEntries(report.rejected.map((r) => [stemOfFile(r.file), r.reason]));
  expect(reasons[id(1)]).toMatch(/not JSON/);
  expect(reasons[id(2)]).toMatch(/Not a sync occurrence/);
  expect(reasons[id(3)]).toBe(`The file is named ${id(3)}; the occurrence is ${id(9)}.`);
  expect(reasons[id(4)]).toMatch(/Not a sync occurrence/);
  // Zero orphans at the top level; nothing set aside reached the CAS.
  expect(readdirSync(spoolRoot)).toEqual(["rejected"]);
  expect(readdirSync(join(spoolRoot, "rejected")).sort()).toEqual(setAside);
  expect(cas.has(sha256Hex(siblingBytes))).toBe(false);
  expect((await lifetime(root, listSyncOccurrences(local1))).map((r) => r.id)).toEqual([valid]);

  // A sibling that lands after its occurrence was set aside joins it; the next scan adds no row.
  landCapture(spoolRoot, id(1), digestOf([wall(0)], 3));
  const late = await lifetime(root, importSyncSpool(spoolRoot));
  expect([late.imported, late.rejected.map((r) => r.file).sort()]).toEqual([
    [],
    [`${id(1)}.capture.json`, `${id(1)}.digest.json.gz`],
  ]);
  expect(readdirSync(spoolRoot)).toEqual(["rejected"]);
  expect((await lifetime(root, listSyncOccurrences(local1))).map((r) => r.id)).toEqual([valid]);
  rmSync(root, { recursive: true, force: true });
});
const stemOfFile = (file: string) => file.slice(0, file.indexOf("."));

test("F1: a malformed name never claims a valid sync's files; only the offending file is set aside", async () => {
  const { root, spoolRoot } = fresh();
  // Each malformed name sorts ahead of the valid triple it shares a UUID prefix with.
  const valid = spool(spoolRoot, {
    at,
    after: basis(4),
    id: FIRST,
    digest: digestOf([wall(0)], 7),
  });
  const strays = [
    `${valid}.bad.sync.json`,
    `${valid}.bad.capture.json`,
    `${valid}.old.digest.json.gz`,
    `${valid.toUpperCase()}x.sync.json`,
  ];
  for (const stray of strays) writeFileSync(join(spoolRoot, stray), "{}");

  const report = await lifetime(root, importSyncSpool(spoolRoot));
  expect(report.imported).toEqual([valid]);
  expect(report.rejected.map((r) => r.file).sort()).toEqual([...strays].sort());
  for (const note of report.rejected) expect(note.reason).toMatch(/not a sync spool name/);
  expect(readdirSync(spoolRoot)).toEqual(["rejected"]);
  expect(readdirSync(join(spoolRoot, "rejected")).sort()).toEqual([...strays].sort());
  const row = await rowOf(root, valid);
  expect([row.capture.outcome, row.capture.blob === null]).toEqual(["captured", false]);
  rmSync(root, { recursive: true, force: true });
});

test("F2: a cleanup fault after commit is reported per file and never stops the next valid sync", async () => {
  const { root, spoolRoot } = fresh();
  // A failed capture names no digest, so nothing reads the directory squatting on its digest name.
  const squatted = spool(spoolRoot, { at, after: basis(4), id: FIRST, capture: "abandoned" });
  const dir = join(spoolRoot, `${squatted}.digest.json.gz`);
  mkdirSync(join(dir, "inner"), { recursive: true });
  const valid = spool(spoolRoot, { at, after: basis(5), digest: digestOf([wall(0)], 7) });

  const report = await lifetime(root, importSyncSpool(spoolRoot));
  expect(report.imported).toEqual([squatted, valid]);
  expect(report.unreadable.map((u) => u.file)).toEqual([`${squatted}.digest.json.gz`]);
  expect(report.unreadable[0]!.reason).toMatch(/could not be removed.*EISDIR/);
  // Never deleted recursively: the directory and its contents stay for the operator.
  expect(existsSync(join(dir, "inner"))).toBe(true);
  expect(readdirSync(spoolRoot)).toEqual([`${squatted}.digest.json.gz`]);

  // The committed orphan path retries the same cleanup and still never throws.
  const again = await lifetime(root, importSyncSpool(spoolRoot));
  expect([again.imported, again.unreadable.map((u) => u.file)]).toEqual([
    [],
    [`${squatted}.digest.json.gz`],
  ]);
  rmSync(dir, { recursive: true });
  const healed = await lifetime(root, importSyncSpool(spoolRoot));
  expect([healed.imported, healed.unreadable, readdirSync(spoolRoot)]).toEqual([[], [], []]);
  expect((await lifetime(root, listSyncOccurrences(local1))).map((r) => r.id).sort()).toEqual(
    [squatted, valid].sort(),
  );
  rmSync(root, { recursive: true, force: true });
});
