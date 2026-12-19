import type { OpRequestOf } from "@pe/host-contracts/operation-types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";
import { DOC, FENCE, hostSource, snapshotOf, stage } from "./space-snapshot-fixtures.ts";

// Chadds SA 7 overview at 9b6931628. A 32-slice response was HTTP 200 but left
// 4207 candidates deferred. Drive the real Host, SQLite and Runner with the same
// focus and context counts. The transport models an entirely cold overview.
test("a 501-member picture reaches all 6991 context members in one bounded overview", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-overview-"));
  const human = mintContext({ kind: "human", via: "local" });
  const placement = { hostDocumentKey: DOC };
  const focus = Array.from({ length: 501 }, (_, i) => ({
    documentKey: DOC,
    placement,
    subjectUniqueId: `item-${i}`,
  }));
  const box = (index: number, padding = 0) => {
    const x = (index % focus.length) * 2;
    return {
      minX: x - padding,
      minY: -padding,
      minZ: -padding,
      maxX: x + 1 + padding,
      maxY: 1 + padding,
      maxZ: 1 + padding,
    };
  };
  const boxes = focus.map((_, i) => box(i, 10));
  const contextCount = 6991;
  let acquired = 0;
  let snapshotBytes = 0;
  const requests: OpRequestOf<"revit.detail.space-scene">[] = [];
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (key, body) => {
      if (key !== "revit.detail.space-scene") return null;
      const req = body as OpRequestOf<"revit.detail.space-scene">;
      requests.push(req);
      // Overview focus primitives do not consume uncached context misses.
      acquired = Math.min(contextCount, acquired + (req.sliceMaxElements ?? 0));
      const remaining = contextCount - acquired;
      const elements = Array.from({ length: focus.length + acquired }, (_, i) => ({
        elementId: 100 + i,
        subjectUniqueId: `item-${i}`,
        outcome: "approximate",
        reason: "unsupported",
        category: "Ducts",
        hostBox: box(i),
      }));
      const snapshot = snapshotOf({
        token: `overview-${requests.length}`,
        revision: 9,
        observedAt: new Date().toISOString(),
        reach: boxes[0]!,
        sources: [hostSource(9)],
        placed: [{ sourceIndex: 0, elements }],
        chunks: [],
      });
      const omissions = remaining ? [{ placement, reason: "deferred" }] : [];
      const { receipt } = stage(host.stateDir, {
        snapshot: {
          ...snapshot,
          coverage: omissions.map((gap) => ({ ...gap, count: remaining })),
          searches: [
            {
              boxes,
              detail: "outline",
              rules: {
                ...snapshot.searches[0]!.rules,
                sources: ["Host"],
                acquisitionRequested: false,
              },
              omissions,
            },
          ],
          focusReadings: focus.map((subject, i) => ({
            subject,
            status: "present",
            bounds: box(i),
          })),
        },
      });
      snapshotBytes += receipt.snapshot!.byteLength;
      return {
        scene: {
          completeness: {
            complete: !remaining,
            limitReason: remaining ? "slice-budget" : null,
            deferredCandidates: remaining,
          },
        },
        evidence: { documentKey: DOC, staging: receipt },
      };
    },
  });
  try {
    const start = performance.now();
    const response = await host.http(
      "/call",
      {
        key: "space.query",
        request: {
          documentKey: DOC,
          question: {
            kind: "scene",
            scene: { focus, contextPaddingFt: 10, contextRepresentation: "overview" },
          },
        },
      },
      human,
      { document: DOC },
    );
    expect(response.status).toBe(200);
    expect(response.json.status).toBe("answered");
    const scene = response.json.answer.artifact.scene;
    console.log("overview", {
      ms: performance.now() - start,
      calls: requests.length,
      snapshotBytes,
      focus: scene.focusElements,
      context: scene.contextElements,
      deferred: scene.completeness.deferredCandidates,
    });
    expect(scene.completeness).toMatchObject({
      complete: true,
      class: "approximate",
      deferredCandidates: 0,
    });
    expect(scene.focusElements).toBe(focus.length);
    expect(scene.contextElements).toBe(contextCount);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ sliceMaxElements: 8192, sliceMaxMilliseconds: 60000 });
  } finally {
    await host.close();
    retireContext(human);
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 60_000);
