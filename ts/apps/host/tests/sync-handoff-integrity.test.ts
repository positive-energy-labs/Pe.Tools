/**
 * J5 · The sync importer trusts Revit's receipt only as far as the bytes prove it, and one bad spool
 * file never stalls another sync. Zero mocks: real spool folder, real `pe.db`, real CAS, restarts as
 * fresh host lifetimes over the same files (`sync-spool-fixtures.ts`).
 */
import { sha256Hex } from "@pe/host-core";
import { createCasStore } from "@pe/host-internal/cas";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
