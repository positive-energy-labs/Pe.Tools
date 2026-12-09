import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
  CasError,
  canonicalJsonString,
  createCasStore,
  sha256Hex,
  type BranchAnnouncementCasObject,
  type WorkCommitCasObject,
} from "./index.ts";

const makeTempDir = () => mkdtempSync(join(tmpdir(), "pe-cas-test-"));

describe("@pe/host-internal/cas", () => {
  test("stores immutable blobs at blobs/sha256/<aa>/<sha>, deduplicates idempotently, and verifies hashes on read", () => {
    const dir = makeTempDir();
    try {
      const cas = createCasStore(dir);
      const bytes = Buffer.from("immutable-geometry-pack-GPK1", "utf8");
      const expectedSha = sha256Hex(bytes);

      const first = cas.putBytes(bytes);
      expect(first.existed).toBe(false);
      expect(first.sha256).toBe(expectedSha);
      expect(first.sizeBytes).toBe(bytes.byteLength);
      expect(first.path).toBe(join(dir, "blobs", "sha256", expectedSha.slice(0, 2), expectedSha));
      expect(existsSync(first.path)).toBe(true);

      const second = cas.putBytes(bytes);
      expect(second.existed).toBe(true);
      expect(second.sha256).toBe(expectedSha);

      expect(cas.has(expectedSha)).toBe(true);
      expect(cas.getBytes(expectedSha)).toEqual(bytes);
      expect(cas.getBytes("0".repeat(64))).toBeNull();

      // Corrupt on disk -> verified read fails closed with CAS_HASH_MISMATCH.
      writeFileSync(first.path, Buffer.from("tampered-bytes", "utf8"));
      expect(() => cas.getBytes(expectedSha)).toThrow(CasError);
      try {
        cas.getBytes(expectedSha);
      } catch (error) {
        expect(error).toBeInstanceOf(CasError);
        expect((error as CasError).code).toBe("CAS_HASH_MISMATCH");
      }

      // Path traversal / non-hex keys refused.
      expect(() => cas.pathOf("../escape")).toThrow(CasError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("canonical JSON produces identical SHA-256 regardless of key insertion order across portable objects", () => {
    const dir = makeTempDir();
    try {
      const cas = createCasStore(dir);
      const a = cas.putJson({ b: 2, a: { y: 1, x: 0 } });
      const b = cas.putJson({ a: { x: 0, y: 1 }, b: 2 });
      expect(a.sha256).toBe(b.sha256);
      expect(b.existed).toBe(true);
      expect(canonicalJsonString({ z: 1, a: 2 })).toBe('{"a":2,"z":1}');

      const commit: WorkCommitCasObject = {
        kind: "work-commit",
        schemaVersion: 1,
        subject: "fans:project:model.rvt",
        parentSha: null,
        author: "human",
        committedAt: "2026-12-08T00:00:00.000Z",
        payload: { cfm: 1200 },
      };
      const putCommit = cas.putPortable(commit);
      expect(cas.getJson<WorkCommitCasObject>(putCommit.sha256)).toEqual(commit);

      const announcement: BranchAnnouncementCasObject = {
        kind: "branch-announcement",
        schemaVersion: 1,
        lineId: "central-1",
        branchName: "siding/alt-ahu",
        headSha: putCommit.sha256,
        createdAt: "2026-12-08T00:00:00.000Z",
        author: "pea",
      };
      const putAnn = cas.putPortable(announcement);
      expect(cas.getJson<BranchAnnouncementCasObject>(putAnn.sha256)).toEqual(announcement);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
