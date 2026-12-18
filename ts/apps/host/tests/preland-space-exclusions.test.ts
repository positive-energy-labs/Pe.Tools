/**
 * Finding #2 (owner-preland-2) real desktop host + Release Pe.Space.Runner counterexample:
 * a capture whose SearchedBox rules advertise picture exclusions (`cad`, `beam-system`, `planting`,
 * `site`) MUST NEVER certify `full-clear` on a strict clearance query; it must refuse with
 * `broader-rules`, while an unrestricted capture containing the obstacle answers `full-blocked`.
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

const REACH: Aabb = { minX: 0, minY: 0, minZ: 0, maxX: 20, maxY: 10, maxZ: 10 };
const MASS_BOX: Aabb = { minX: 9, minY: 4, minZ: 4, maxX: 11, maxY: 6, maxZ: 6 };
const CLEARANCE_QUESTION = {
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

describe("owner-preland-2: picture-excluded capture rules vs strict clearance", () => {
  test("real host + Release runner refuses picture-excluded capture instead of certifying full-clear", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-preland-excl-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    const basis = { key: DOC, source: DOC, fence: FENCE, revision: 9 };

    const massObstacle = encodeSolidBoxChunk({
      docKey: DOC,
      elementId: 401,
      uniqueId: "mass-blocker",
      category: "Mass",
      box: MASS_BOX,
    });

    let nextReply: unknown = null;
    const host = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      reply: (key) => (key === "revit.detail.space-scene" ? nextReply : null),
    });
    try {
      const call = (key: string, request: unknown) =>
        host.http("/call", { key, request }, human, { document: DOC });

      // 1. Stage a capture whose searched rules declare picture exclusions (dropping Mass/ImportInstance/site).
      const baseExcluded = snapshotOf({
        token: "pic-excl-1",
        revision: 9,
        observedAt: "2026-12-18T08:00:00Z",
        reach: REACH,
        sources: [hostSource(9)],
        placed: [{ sourceIndex: 0, elements: [] }],
        chunks: [],
      });
      const excludedSnapshot = {
        ...baseExcluded,
        searchedBoxes: [
          {
            ...baseExcluded.searchedBoxes[0]!,
            rules: {
              ...baseExcluded.searchedBoxes[0]!.rules,
              sources: ["Host"],
              excludedClasses: ["cad", "beam-system", "planting", "site"],
            },
          },
        ],
      };

      const stagedExcluded = stage(host.stateDir, { snapshot: excludedSnapshot, chunks: [] });
      nextReply = { evidence: { documentKey: DOC, staging: stagedExcluded.receipt } };
      const cap1 = await call("revit.detail.space-scene", { bounds: REACH });
      expect(cap1.status, cap1.text).toBe(200);
      const excludedObsId = cap1.json.evidence.observationId as string;

      // Dated strict clearance against the picture-excluded capture must refuse with broader-rules, never full-clear.
      const dated = await call("space.query", {
        documentKey: DOC,
        basis,
        observationId: excludedObsId,
        question: CLEARANCE_QUESTION,
      });
      expect(dated.status, dated.text).toBe(200);
      expect(dated.json.status).toBe("gap");
      expect(dated.json.gap.kind).toBe("broader-rules");

      // 2. Unrestricted capture includes the Mass obstacle and certifies full-blocked.
      const unrestrictedSnapshot = snapshotOf({
        token: "unrestricted-1",
        revision: 9,
        observedAt: "2026-12-18T08:01:00Z",
        reach: REACH,
        sources: [hostSource(9)],
        placed: [
          {
            sourceIndex: 0,
            elements: [
              {
                elementId: 401,
                subjectUniqueId: "mass-blocker",
                chunkSha256: massObstacle.ref.sha256,
                outcome: "acquired",
                reason: "none",
                hostBox: MASS_BOX,
                category: "Mass",
              },
            ],
          },
        ],
        chunks: [massObstacle.ref],
      });
      unrestrictedSnapshot.searchedBoxes[0]!.rules.sources = ["Host"];
      const stagedUnrestricted = stage(host.stateDir, {
        snapshot: unrestrictedSnapshot,
        chunks: [massObstacle.chunk.bytes],
      });
      nextReply = { evidence: { documentKey: DOC, staging: stagedUnrestricted.receipt } };
      const cap2 = await call("revit.detail.space-scene", { bounds: REACH });
      expect(cap2.status, cap2.text).toBe(200);
      const unrestrictedObsId = cap2.json.evidence.observationId as string;

      const blocked = await call("space.query", {
        documentKey: DOC,
        basis,
        observationId: unrestrictedObsId,
        question: CLEARANCE_QUESTION,
      });
      expect(blocked.status, blocked.text).toBe(200);
      expect(blocked.json.status).toBe("answered");
      expect(blocked.json.answer.verdict).toBe("full-blocked");
    } finally {
      await host.close();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
