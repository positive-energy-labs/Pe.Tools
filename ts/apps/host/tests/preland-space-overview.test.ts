/**
 * Finding #5 (owner-preland-5) real desktop host + Release Pe.Space.Runner proofs:
 * 1) Cold Overview with >64 uncached context elements (120 elements) completes cleanly across
 *    progressive bounded slices (`slice-budget` with strictly decreasing deferred counts),
 *    then a strict mesh clearance query over the same region acquires mesh detail instead of
 *    sticking on `broader-rules`.
 * 2) When an earlier Overview was interrupted/partial (64 of 120 elements, 56 deferred), a
 *    second live Overview request completes cleanly to all 120 elements instead of reusing the
 *    stale partial capture as complete.
 */
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { RUNNER_BINARY, encodeSolidBoxChunk, type Aabb } from "./space-fixtures.ts";
import { bootSpaceHost } from "./space-host.ts";
import { DOC, FENCE, hostSource, snapshotOf, stage } from "./space-snapshot-fixtures.ts";

const REACH: Aabb = { minX: 0, minY: 0, minZ: 0, maxX: 40, maxY: 20, maxZ: 12 };
const BLOCKER_BOX: Aabb = { minX: 9, minY: 4, minZ: 4, maxX: 11, maxY: 6, maxZ: 6 };
const TOTAL_ELEMENTS = 120;

const OVERVIEW_QUESTION = {
  kind: "scene" as const,
  scene: {
    focus: [],
    contextPaddingFt: 0,
    contextRepresentation: "overview" as const,
    bounds: REACH,
  },
};

const STRICT_CLEARANCE_QUESTION = {
  kind: "clearance" as const,
  clearance: {
    polyline: [
      [2, 5, 5],
      [18, 5, 5],
    ],
    widthFt: 1,
    heightFt: 1,
    clearanceFt: 0.25,
  },
};

function elementBox(index: number): Aabb {
  if (index === 0) return BLOCKER_BOX;
  const x = 1 + (index % 30);
  const y = 12 + Math.floor(index / 30) * 1.5;
  return { minX: x, minY: y, minZ: 2, maxX: x + 0.5, maxY: y + 0.5, maxZ: 3 };
}

/**
 * What `Scene.Capture` stages for an overview slice that read `capturedCount` elements: each read
 * one approximately, and the slice stop's deferrals as one unbounded placement-wide omission and one
 * gap counting them all, never an element row each (Chadds SA 7 detailed: 39.46 MB).
 */
function buildOverviewSnapshot(token: string, observedAt: string, capturedCount: number) {
  const elements = [];
  const omissions: unknown[] = [];
  const coverage: unknown[] = [];
  const deferred = TOTAL_ELEMENTS - Math.min(capturedCount, TOTAL_ELEMENTS);
  for (let i = 0; i < TOTAL_ELEMENTS - deferred; i++) {
    const uid = i === 0 ? "blocker-beam" : `ctx-${String(i).padStart(3, "0")}`;
    elements.push({
      elementId: 1000 + i,
      subjectUniqueId: uid,
      outcome: "approximate",
      reason: "unsupported",
      hostBox: elementBox(i),
      category: i === 0 ? "Structural Framing" : "Generic Models",
    });
    coverage.push({
      placement: { hostDocumentKey: DOC },
      subjectUniqueId: uid,
      reason: "approximate",
      count: 1,
    });
  }
  if (deferred > 0) {
    omissions.push({
      placement: { hostDocumentKey: DOC },
      subjectUniqueId: null,
      reason: "deferred",
      box: null,
    });
    coverage.push({ placement: { hostDocumentKey: DOC }, reason: "deferred", count: deferred });
  }
  const base = snapshotOf({
    token,
    revision: 9,
    observedAt,
    reach: REACH,
    sources: [hostSource(9)],
    placed: [{ sourceIndex: 0, elements }],
    chunks: [],
  });
  return {
    ...base,
    coverage,
    searches: [
      {
        boxes: [REACH],
        detail: "outline",
        rules: {
          sources: ["Host"],
          categories: [],
          kinds: ["Solid", "Mesh"],
          layers: [],
          exclusions: [],
          acquisitionRequested: false,
        },
        omissions,
      },
    ],
  };
}

describe("owner-preland-5: cold Overview >64 elements, partial recovery, and detail upgrade", () => {
  test("cold Overview >64 elements completes progressively, then strict clearance acquires mesh detail", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-preland-ov-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });

    const blockerChunk = encodeSolidBoxChunk({
      docKey: DOC,
      elementId: 1000,
      uniqueId: "blocker-beam",
      category: "Structural Framing",
      box: BLOCKER_BOX,
    });

    let overviewCached = 0;
    const overviewProgress: number[] = [];
    const wireRequests: Array<Record<string, unknown>> = [];

    const host = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      reply: (key, body) => {
        if (key !== "revit.detail.space-scene") return null;
        const req = body as Record<string, unknown>;
        wireRequests.push(req);

        if (req.contextRepresentation === "overview") {
          const cap = typeof req.sliceMaxElements === "number" ? req.sliceMaxElements : 64;
          overviewCached = Math.min(TOTAL_ELEMENTS, overviewCached + cap);
          const deferred = TOTAL_ELEMENTS - overviewCached;
          const complete = deferred === 0;
          overviewProgress.push(deferred);
          const staged = stage(host.stateDir, {
            snapshot: buildOverviewSnapshot(
              `ov-${wireRequests.length}`,
              `2026-12-18T08:1${wireRequests.length}:00Z`,
              overviewCached,
            ),
          });
          return {
            scene: {
              completeness: {
                complete,
                deferredCandidates: deferred,
                limitReason: complete ? null : "slice-budget",
              },
            },
            evidence: { documentKey: DOC, staging: staged.receipt },
          };
        }

        // Meshes acquisition for the strict clearance query.
        const meshSnap = snapshotOf({
          token: `mesh-${wireRequests.length}`,
          revision: 9,
          observedAt: `2026-12-18T08:2${wireRequests.length}:00Z`,
          reach: REACH,
          sources: [hostSource(9)],
          placed: [
            {
              sourceIndex: 0,
              elements: [
                {
                  elementId: 1000,
                  subjectUniqueId: "blocker-beam",
                  chunkSha256: blockerChunk.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: BLOCKER_BOX,
                  category: "Structural Framing",
                },
              ],
            },
          ],
          chunks: [blockerChunk.ref],
        });
        meshSnap.searches[0]!.rules.sources = ["Host"];
        const staged = stage(host.stateDir, {
          snapshot: meshSnap,
          chunks: [blockerChunk.chunk.bytes],
        });
        return {
          scene: {
            completeness: { complete: true, deferredCandidates: 0, limitReason: null },
          },
          evidence: { documentKey: DOC, staging: staged.receipt },
        };
      },
    });

    try {
      const call = (key: string, request: unknown) =>
        host.http("/call", { key, request }, human, { document: DOC });

      // 1. Cold Overview with 120 uncached elements completes progressively (64 -> 120).
      const ovRes = await call("space.query", {
        documentKey: DOC,
        question: OVERVIEW_QUESTION,
      });
      expect(ovRes.status, ovRes.text).toBe(200);
      expect(ovRes.json.status).toBe("answered");
      expect(overviewProgress).toEqual([56, 0]);
      expect(ovRes.json.answer.artifact.scene.completeness.complete).toBe(true);
      expect(ovRes.json.answer.artifact.scene.completeness.deferredCandidates).toBe(0);
      expect(ovRes.json.answer.artifact.scene.elements).toBe(TOTAL_ELEMENTS);
      expect(
        (ovRes.json.answer.omissions as Array<{ reason: string }>).some(
          (o) => o.reason === "deferred",
        ),
      ).toBe(false);

      // 2. Strict mesh clearance over the same overview-only region MUST acquire mesh detail, never stick on broader-rules!
      const callsBeforeClearance = wireRequests.length;
      const clearRes = await call("space.query", {
        documentKey: DOC,
        question: STRICT_CLEARANCE_QUESTION,
      });
      expect(clearRes.status, clearRes.text).toBe(200);
      expect(clearRes.json.status, JSON.stringify(clearRes.json.gap)).toBe("answered");
      expect(clearRes.json.answer.verdict).toBe("full-blocked");
      expect(wireRequests.length).toBeGreaterThan(callsBeforeClearance);
      expect(wireRequests[callsBeforeClearance]!.contextRepresentation).toBe("meshes");
    } finally {
      await host.close();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  test("interrupted partial Overview never poisons a subsequent complete Overview", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-preland-ov-partial-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    const basis = { key: DOC, source: DOC, fence: FENCE, revision: 9 };

    let nextReply: unknown = null;
    let liveOverviewCalls = 0;

    const host = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      reply: (key, body) => {
        if (key !== "revit.detail.space-scene") return null;
        if (nextReply) {
          const reply = nextReply;
          nextReply = null;
          return reply;
        }
        const req = body as Record<string, unknown>;
        if (req.contextRepresentation === "overview") {
          liveOverviewCalls++;
          const staged = stage(host.stateDir, {
            snapshot: buildOverviewSnapshot(
              `ov-complete-${liveOverviewCalls}`,
              `2026-12-18T08:3${liveOverviewCalls}:00Z`,
              TOTAL_ELEMENTS,
            ),
          });
          return {
            scene: {
              completeness: { complete: true, deferredCandidates: 0, limitReason: null },
            },
            evidence: { documentKey: DOC, staging: staged.receipt },
          };
        }
        return null;
      },
    });

    try {
      const call = (key: string, request: unknown) =>
        host.http("/call", { key, request }, human, { document: DOC });

      // 1. Seed a partial Overview capture (64 of 120 captured, 56 deferred), as left by an interrupted run.
      const stagedPartial = stage(host.stateDir, {
        snapshot: buildOverviewSnapshot("ov-partial-1", "2026-12-18T08:30:00Z", 64),
      });
      nextReply = {
        scene: {
          completeness: {
            complete: false,
            deferredCandidates: 56,
            limitReason: "slice-budget-exhausted",
          },
        },
        evidence: { documentKey: DOC, staging: stagedPartial.receipt },
      };
      const seedRes = await call("revit.detail.space-scene", {
        bounds: REACH,
        contextRepresentation: "overview",
      });
      expect(seedRes.status, seedRes.text).toBe(200);

      // Dated read against that partial honestly discloses partial/deferred.
      const datedPartial = await call("space.query", {
        documentKey: DOC,
        basis,
        question: OVERVIEW_QUESTION,
      });
      expect(datedPartial.status, datedPartial.text).toBe(200);
      expect(datedPartial.json.status).toBe("answered");
      expect(datedPartial.json.answer.artifact.scene.completeness.complete).toBe(false);
      expect(datedPartial.json.answer.artifact.scene.elements).toBe(64);
      // The one counted gap still tells the picture and Pea how many were deferred.
      expect(datedPartial.json.answer.artifact.scene.completeness.deferredCandidates).toBe(56);
      expect(
        (datedPartial.json.answer.omissions as Array<{ reason: string; count: number }>)
          .filter((o) => o.reason === "deferred")
          .reduce((sum, o) => sum + o.count, 0),
      ).toBe(56);

      // 2. Live Overview query MUST NOT reuse the stale partial as complete; it acquires the full 120 cleanly.
      const liveComplete = await call("space.query", {
        documentKey: DOC,
        question: OVERVIEW_QUESTION,
      });
      expect(liveComplete.status, liveComplete.text).toBe(200);
      expect(liveComplete.json.status).toBe("answered");
      expect(liveOverviewCalls).toBe(1);
      expect(liveComplete.json.answer.artifact.scene.completeness.complete).toBe(true);
      expect(liveComplete.json.answer.artifact.scene.completeness.deferredCandidates).toBe(0);
      expect(liveComplete.json.answer.artifact.scene.elements).toBe(TOTAL_ELEMENTS);
      expect(
        (liveComplete.json.answer.omissions as Array<{ reason: string }>).some(
          (o) => o.reason === "deferred",
        ),
      ).toBe(false);
    } finally {
      await host.close();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  test("overview-only evidence does not trap a live strict clearance query on broader-rules", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-preland-ov-broader-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    const blockerChunk = encodeSolidBoxChunk({
      docKey: DOC,
      elementId: 1000,
      uniqueId: "blocker-beam",
      category: "Structural Framing",
      box: BLOCKER_BOX,
    });

    let nextReply: unknown = null;
    const meshRequests: Array<Record<string, unknown>> = [];

    const host = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      reply: (key, body) => {
        if (key !== "revit.detail.space-scene") return null;
        if (nextReply) {
          const reply = nextReply;
          nextReply = null;
          return reply;
        }
        const req = body as Record<string, unknown>;
        meshRequests.push(req);
        const meshSnap = snapshotOf({
          token: `mesh-upgrade-${meshRequests.length}`,
          revision: 9,
          observedAt: "2026-12-18T08:41:00Z",
          reach: REACH,
          sources: [hostSource(9)],
          placed: [
            {
              sourceIndex: 0,
              elements: [
                {
                  elementId: 1000,
                  subjectUniqueId: "blocker-beam",
                  chunkSha256: blockerChunk.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: BLOCKER_BOX,
                  category: "Structural Framing",
                },
              ],
            },
          ],
          chunks: [blockerChunk.ref],
        });
        meshSnap.searches[0]!.rules.sources = ["Host"];
        const staged = stage(host.stateDir, {
          snapshot: meshSnap,
          chunks: [blockerChunk.chunk.bytes],
        });
        return {
          scene: { completeness: { complete: true, deferredCandidates: 0, limitReason: null } },
          evidence: { documentKey: DOC, staging: staged.receipt },
        };
      },
    });

    try {
      const call = (key: string, request: unknown) =>
        host.http("/call", { key, request }, human, { document: DOC });

      // Seed complete overview-only evidence for REACH.
      const stagedOv = stage(host.stateDir, {
        snapshot: buildOverviewSnapshot("ov-only-complete", "2026-12-18T08:40:00Z", TOTAL_ELEMENTS),
      });
      nextReply = {
        scene: { completeness: { complete: true, deferredCandidates: 0, limitReason: null } },
        evidence: { documentKey: DOC, staging: stagedOv.receipt },
      };
      expect(
        (
          await call("revit.detail.space-scene", {
            bounds: REACH,
            contextRepresentation: "overview",
          })
        ).status,
      ).toBe(200);

      // Live strict clearance over the overview-only region must acquire mesh detail and answer full-blocked.
      const res = await call("space.query", {
        documentKey: DOC,
        question: STRICT_CLEARANCE_QUESTION,
      });
      expect(res.status, res.text).toBe(200);
      expect(res.json.status, JSON.stringify(res.json.gap)).toBe("answered");
      expect(res.json.answer.verdict).toBe("full-blocked");
      expect(meshRequests).toHaveLength(1);
      expect(meshRequests[0]!.contextRepresentation).toBe("meshes");
    } finally {
      await host.close();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
