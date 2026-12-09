import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";
import { makeCacheDb, type Box3D } from "../sqlite/index.ts";
import { effectTest } from "../tests/effect-test.ts";
import { makeSmartScriptQueue } from "./index.ts";

const makeTempDir = () => mkdtempSync(join(tmpdir(), "pe-script-queue-test-"));

const DOC = "project:file:C:/Models/Ducts.rvt";
const SNAP = "snap:main";
const ROOM_BOX: Box3D = { minX: 0, minY: 0, minZ: 0, maxX: 20, maxY: 20, maxZ: 12 };
const OUTSIDE_BOX_A: Box3D = { minX: 50, minY: 50, minZ: 0, maxX: 55, maxY: 52, maxZ: 10 };
const OUTSIDE_BOX_B: Box3D = { minX: 60, minY: 60, minZ: 0, maxX: 65, maxY: 62, maxZ: 10 };
const INSIDE_BOX: Box3D = { minX: 5, minY: 5, minZ: 8, maxX: 12, maxY: 7, maxZ: 10 };

describe("@pe/host-internal/queue 4-predicate smart script-queue eviction", () => {
  effectTest(
    "reuses deterministic reads on unrelated edits, invalidates members on old+new bounds (enter/leave), enforces exists/epoch/unknown fail-closed, and NEVER evicts or coalesces writes",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (d) =>
          Effect.sync(() => rmSync(d, { recursive: true, force: true })),
        );
        const cache = yield* makeCacheDb({
          dbPath: join(dir, "cache.db"),
          casRootDir: dir,
        });
        const queue = makeSmartScriptQueue(cache);

        // Seed initial spatial state and dep_state baseline.
        yield* cache.upsertSpatialRows([
          {
            snapshotId: SNAP,
            uniqueId: "duct-in-room",
            elementId: 101,
            box: INSIDE_BOX,
          },
          {
            snapshotId: SNAP,
            uniqueId: "duct-outside",
            elementId: 102,
            box: OUTSIDE_BOX_A,
          },
        ]);
        yield* queue.setDepState({
          documentKey: DOC,
          predicate: "value",
          targetKey: "duct-in-room:Flow",
          currentHash: "hash-500cfm",
        });
        yield* queue.setDepState({
          documentKey: DOC,
          predicate: "exists",
          targetKey: "duct-in-room",
          existsFlag: true,
        });
        yield* queue.setDepState({
          documentKey: DOC,
          predicate: "epoch",
          targetKey: DOC,
          currentHash: "1",
          epoch: 1,
        });

        const initialMembersHash = yield* queue.computeMembersHash(SNAP, ROOM_BOX);

        // (a) Complete a deterministic read with value + members + exists + epoch predicates.
        const submittedRead = yield* queue.submitJob({
          id: "read-1",
          kind: "read",
          documentKey: DOC,
          cacheKey: "calc:room-ducts:L1",
          deps: [
            { predicate: "value", targetKey: "duct-in-room:Flow", expectedHash: "hash-500cfm" },
            {
              predicate: "members",
              snapshotId: SNAP,
              targetKey: "room-L1",
              box: ROOM_BOX,
              expectedHash: initialMembersHash,
            },
            { predicate: "exists", targetKey: "duct-in-room", expectedExists: true },
            { predicate: "epoch", targetKey: DOC, expectedEpoch: 1 },
          ],
        });
        expect(submittedRead).toEqual({ action: "queued", jobId: "read-1" });
        yield* queue.completeJob("read-1", { totalCfm: 500, elements: ["duct-in-room"] });

        // Queue a pending calc depending on room members + a write job!
        yield* queue.submitJob({
          id: "calc-room-1",
          kind: "calc",
          documentKey: DOC,
          cacheKey: "calc:pressure-drop:L1",
          deps: [
            {
              predicate: "members",
              snapshotId: SNAP,
              targetKey: "room-L1",
              box: ROOM_BOX,
              expectedHash: initialMembersHash,
            },
          ],
        });
        // Two identical writes MUST NEVER coalesce into one job!
        const w1 = yield* queue.submitJob({
          id: "write-1",
          kind: "write",
          documentKey: DOC,
          cacheKey: "write:set-flow",
          deps: [{ predicate: "epoch", targetKey: DOC, expectedEpoch: 1 }],
        });
        const w2 = yield* queue.submitJob({
          id: "write-2",
          kind: "write",
          documentKey: DOC,
          cacheKey: "write:set-flow",
          deps: [{ predicate: "epoch", targetKey: DOC, expectedEpoch: 1 }],
        });
        expect(w1).toEqual({ action: "queued", jobId: "write-1" });
        expect(w2).toEqual({ action: "queued", jobId: "write-2" });

        // (a) Unrelated edit: duct-outside moves between two boxes outside ROOM_BOX + unrelated param edit.
        const unrelatedReport = yield* queue.applyDocChanges(DOC, [
          {
            changeKind: "modified",
            uniqueId: "duct-outside",
            elementId: 102,
            snapshotId: SNAP,
            oldBox: OUTSIDE_BOX_A,
            newBox: OUTSIDE_BOX_B,
            paramKey: "Comments",
            valueHash: "hash-unrelated",
          },
        ]);
        expect(unrelatedReport.supersededJobIds).toEqual([]);
        expect(unrelatedReport.preservedWriteJobIds.toSorted()).toEqual(["write-1", "write-2"]);
        expect(unrelatedReport.unaffectedJobIds).toEqual(["calc-room-1"]);

        // Re-submitting the deterministic read REUSES cached result from CAS!
        const reusedRead = yield* queue.submitJob<{ totalCfm: number; elements: string[] }>({
          id: "read-2",
          kind: "read",
          documentKey: DOC,
          cacheKey: "calc:room-ducts:L1",
          deps: [],
        });
        expect(reusedRead.action).toBe("reused");
        if (reusedRead.action === "reused") {
          expect(reusedRead.reusedFromJobId).toBe("read-1");
          expect(reusedRead.result).toEqual({ totalCfm: 500, elements: ["duct-in-room"] });
        }

        // (b1) Duct moving INTO ROOM_BOX invalidates via newBox overlap!
        const enterReport = yield* queue.applyDocChanges(DOC, [
          {
            changeKind: "modified",
            uniqueId: "duct-outside",
            elementId: 102,
            snapshotId: SNAP,
            oldBox: OUTSIDE_BOX_B,
            newBox: { minX: 14, minY: 14, minZ: 8, maxX: 18, maxY: 16, maxZ: 10 },
          },
        ]);
        expect(enterReport.supersededJobIds).toEqual(["calc-room-1"]);
        expect(enterReport.preservedWriteJobIds.toSorted()).toEqual(["write-1", "write-2"]);
        expect((yield* queue.getJob("calc-room-1"))?.state).toBe("superseded");
        // Previously completed read now evaluates to "different" and CANNOT be reused!
        expect(yield* queue.evaluateJobDeps(DOC, "read-1")).toBe("different");
        const missAfterEnter = yield* queue.submitJob({
          id: "read-3",
          kind: "read",
          documentKey: DOC,
          cacheKey: "calc:room-ducts:L1",
          deps: [],
        });
        expect(missAfterEnter).toEqual({ action: "queued", jobId: "read-3" });

        // (b2) Duct moving OUT OF ROOM_BOX invalidates via oldBox overlap!
        const membersWithTwo = yield* queue.computeMembersHash(SNAP, ROOM_BOX);
        yield* queue.submitJob({
          id: "calc-room-2",
          kind: "calc",
          documentKey: DOC,
          cacheKey: "calc:pressure-drop:L1",
          deps: [
            {
              predicate: "members",
              snapshotId: SNAP,
              targetKey: "room-L1",
              box: ROOM_BOX,
              expectedHash: membersWithTwo,
            },
          ],
        });
        const leaveReport = yield* queue.applyDocChanges(DOC, [
          {
            changeKind: "modified",
            uniqueId: "duct-outside",
            elementId: 102,
            snapshotId: SNAP,
            oldBox: { minX: 14, minY: 14, minZ: 8, maxX: 18, maxY: 16, maxZ: 10 },
            newBox: OUTSIDE_BOX_A,
          },
        ]);
        expect(leaveReport.supersededJobIds).toContain("calc-room-2");
        expect(leaveReport.preservedWriteJobIds.toSorted()).toEqual(["write-1", "write-2"]);

        // (c) Element deletion triggers `exists` predicate.
        yield* queue.submitJob({
          id: "calc-exists",
          kind: "calc",
          documentKey: DOC,
          cacheKey: "calc:exists-check",
          deps: [{ predicate: "exists", targetKey: "duct-in-room", expectedExists: true }],
        });
        const deleteReport = yield* queue.applyDocChanges(DOC, [
          {
            changeKind: "deleted",
            uniqueId: "duct-in-room",
            elementId: 101,
            snapshotId: SNAP,
            oldBox: INSIDE_BOX,
            newBox: null,
          },
        ]);
        expect(deleteReport.supersededJobIds).toContain("calc-exists");
        expect(deleteReport.preservedWriteJobIds.toSorted()).toEqual(["write-1", "write-2"]);

        // (d) Conservative `epoch` bump invalidates epoch-dependent jobs while preserving writes.
        yield* queue.submitJob({
          id: "calc-epoch",
          kind: "calc",
          documentKey: DOC,
          cacheKey: "calc:epoch-check",
          deps: [{ predicate: "epoch", targetKey: DOC, expectedEpoch: 1 }],
        });
        const epochReport = yield* queue.applyDocChanges(DOC, [{ changeKind: "epoch" }]);
        expect(epochReport.supersededJobIds).toContain("calc-epoch");
        expect(epochReport.preservedWriteJobIds.toSorted()).toEqual(["write-1", "write-2"]);

        // (e) Fail-closed `unknown`: missing dep_state or unknown spatial bounds invalidates!
        yield* queue.submitJob({
          id: "calc-unknown-val",
          kind: "calc",
          documentKey: DOC,
          cacheKey: "calc:unknown-val",
          deps: [{ predicate: "value", targetKey: "unseen-elem:Size", expectedHash: "h1" }],
        });
        expect(yield* queue.evaluateJobDeps(DOC, "calc-unknown-val")).toBe("unknown");
        yield* queue.submitJob({
          id: "calc-unknown-spatial",
          kind: "calc",
          documentKey: DOC,
          cacheKey: "calc:unknown-spatial",
          deps: [
            {
              predicate: "members",
              snapshotId: SNAP,
              targetKey: "room-L1",
              box: ROOM_BOX,
              expectedHash: yield* queue.computeMembersHash(SNAP, ROOM_BOX),
            },
          ],
        });
        const unknownReport = yield* queue.applyDocChanges(DOC, [
          {
            changeKind: "transaction",
            snapshotId: SNAP,
            unknownSpatialBounds: true,
          },
        ]);
        expect(unknownReport.supersededJobIds).toContain("calc-unknown-val");
        expect(unknownReport.supersededJobIds).toContain("calc-unknown-spatial");

        // (f) Writes are STILL queued after every single invalidation event!
        expect((yield* queue.getJob("write-1"))?.state).toBe("queued");
        expect((yield* queue.getJob("write-2"))?.state).toBe("queued");
      }),
  );
});
