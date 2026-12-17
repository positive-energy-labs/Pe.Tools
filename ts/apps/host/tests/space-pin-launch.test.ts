/**
 * Pin launch-element start-cap proofs (w2-pin-self-blocked / r-host-derive-filter-launders).
 * Zero mocks: real desktop host (real `pe.db`, real CAS, real HTTP `/pe/space/pins`), real built
 * `Pe.Space.Runner`, using the exact J5 `duct-a` + `beam-b` world plus an empty-geometry element.
 */
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";
import { encodeSolidBoxChunk, RUNNER_BINARY, type Aabb } from "./space-fixtures.ts";
import { DOC, FENCE, hostSource, sha, snapshotOf, stage } from "./space-snapshot-fixtures.ts";

const REACH: Aabb = { minX: -4, minY: -8, minZ: -4, maxX: 16, maxY: 12, maxZ: 10 };

const ductA = encodeSolidBoxChunk({
  docKey: DOC,
  elementId: 100,
  uniqueId: "duct-a",
  category: "Ducts",
  box: { minX: 0, minY: 0, minZ: 0, maxX: 12, maxY: 1, maxZ: 1 },
});
const beamB = encodeSolidBoxChunk({
  docKey: DOC,
  elementId: 101,
  uniqueId: "beam-b",
  category: "Structural Framing",
  box: { minX: 5, minY: -3, minZ: 2, maxX: 6, maxY: 4, maxZ: 3 },
});

function psc1For(uniqueIds: readonly string[]) {
  const json = new TextEncoder().encode(
    JSON.stringify({
      evidence: { documentKey: DOC, revision: 3 },
      elements: uniqueIds.map((uniqueId) => ({ focus: true, handle: { uniqueId } })),
    }),
  );
  const bytes = new Uint8Array(8 + json.byteLength + 12);
  bytes.set([0x50, 0x53, 0x43, 0x31]);
  new DataView(bytes.buffer).setInt32(4, json.byteLength, true);
  bytes.set(json, 8);
  return bytes;
}

describe("space pin launch-element start-cap exemption", () => {
  test("clean launch clears without self-blocking; every penetration, re-entry and caller laundering attack still blocks or refuses", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-space-pin-launch-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    try {
      let pendingReply: unknown = null;
      const host = await bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: true,
        reply: (key) => (key.startsWith("revit.detail.space-") ? pendingReply : null),
      });
      try {
        const sceneBytes = psc1For(["duct-a", "beam-b", "empty-subject"]);
        const staged = stage(host.stateDir, {
          snapshot: snapshotOf({
            token: "launch-world",
            revision: 3,
            observedAt: "2026-12-17T09:00:00Z",
            reach: REACH,
            sources: [hostSource(3)],
            placed: [
              {
                sourceIndex: 0,
                elements: [
                  {
                    elementId: 100,
                    subjectUniqueId: "duct-a",
                    chunkSha256: ductA.ref.sha256,
                    outcome: "acquired",
                    reason: "none",
                  },
                  {
                    elementId: 101,
                    subjectUniqueId: "beam-b",
                    chunkSha256: beamB.ref.sha256,
                    outcome: "acquired",
                    reason: "none",
                  },
                  {
                    elementId: 102,
                    subjectUniqueId: "empty-subject",
                    outcome: "empty",
                    reason: "none",
                  },
                ],
              },
            ],
            chunks: [ductA.ref, beamB.ref],
          }),
          chunks: [ductA.chunk.bytes, beamB.chunk.bytes],
          scene: sceneBytes,
        });
        pendingReply = {
          scene: { elements: 3 },
          evidence: {
            documentKey: DOC,
            artifact: {
              id: sha(sceneBytes),
              url: `/pe/space/scenes/${sha(sceneBytes)}/artifact`,
              bytes: sceneBytes.byteLength,
            },
            staging: staged.receipt,
          },
        };
        const ingested = await host.http(
          "/call",
          { key: "revit.detail.space-scene", request: { elementIds: [100] } },
          human,
          { document: DOC },
        );
        expect(ingested.status, ingested.text).toBe(200);
        const observationId = ingested.json.evidence.observationId as string;

        const pinOf = (
          subject: string,
          path: number[][],
          clearance: Record<string, unknown> = { widthFt: 1, heightFt: 1, clearanceFt: 0 },
          extra: Record<string, unknown> = {},
        ) => ({
          selection: {
            basis: { key: DOC, source: DOC, fence: FENCE, revision: 3 },
            observationId,
          },
          scene: sha(sceneBytes),
          subject,
          path,
          stationFt: 0.5,
          section: { kind: "plane", axis: "x", offset: 5.5, keep: "below" },
          camera: { kind: "orbit", pivot: [5.5, 0.5, 1.5], yaw: 1, elev: 0.6, zoom: 1 },
          measurement: { derive: "clearance", clearance },
          omissions: [],
          ...extra,
        });

        // 1a. Path starting on duct-a (perpendicular exit off top face) and leaving cleanly -> full-clear.
        const cleanUp = await host.http(
          "/pe/space/pins",
          pinOf(
            "UniqueId:duct-a",
            [
              [2, 0.5, 1],
              [2, 0.5, 4],
            ],
            { widthFt: 1, heightFt: 1, clearanceFt: 0.1 },
          ),
          human,
        );
        expect(cleanUp.status, cleanUp.text).toBe(200);
        expect(cleanUp.json.measurement).toMatchObject({
          by: "host",
          verdict: "full-clear",
          valueFt: null,
          method: "engine-sweep",
          obstructions: [],
        });

        // 1b. Oblique edge-adjacent exit matching live j5w.log geometry (leaving duct-a cleanly away from beam-b) -> full-clear.
        const cleanOblique = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:duct-a", [
            [2.5, -2.6645352591003757e-15, 0.9503864579567542],
            [2.0, -0.026600973027195884, 2.8369166351296524],
          ]),
          human,
        );
        expect(cleanOblique.status, cleanOblique.text).toBe(200);
        expect(cleanOblique.json.measurement).toMatchObject({
          by: "host",
          verdict: "full-clear",
          valueFt: null,
          obstructions: [],
        });

        // 1c. Live j5w.log crossing from duct-a into beam-b -> full-blocked naming ONLY beam-b, never duct-a.
        const crossingHit = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:duct-a", [
            [5.500000000000005, -2.6645352591003757e-15, 0.9503864579567542],
            [4.999999999999999, -0.026600973027195884, 2.8369166351296524],
          ]),
          human,
        );
        expect(crossingHit.status, crossingHit.text).toBe(200);
        expect(crossingHit.json.measurement.verdict).toBe("full-blocked");
        expect(
          crossingHit.json.measurement.obstructions.map(
            (o: { handle: { uniqueId: string } }) => o.handle.uniqueId,
          ),
        ).toEqual(["beam-b"]);

        // 2. Path through pinned beam-b, starting OUTSIDE beam-b -> full-blocked.
        const outsideThroughBeam = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:beam-b", [
            [2, 0.5, 2.5],
            [9, 0.5, 2.5],
          ]),
          human,
        );
        expect(outsideThroughBeam.status, outsideThroughBeam.text).toBe(200);
        expect(outsideThroughBeam.json.measurement.verdict).toBe("full-blocked");
        expect(
          outsideThroughBeam.json.measurement.obstructions.map(
            (o: { handle: { uniqueId: string } }) => o.handle.uniqueId,
          ),
        ).toContain("beam-b");

        // 3. Path starting INSIDE beam-b (beam-b as subject/launch) passing through its body / opposite face -> full-blocked.
        for (const path of [
          [
            [5.5, 0.5, 2.5],
            [9, 0.5, 2.5],
          ],
          [
            [5.2, 0.5, 2.5],
            [5.8, 0.5, 2.5],
          ],
          [
            [5.0, 0.5, 2.5],
            [9, 0.5, 2.5],
          ],
        ]) {
          const insideBeam = await host.http(
            "/pe/space/pins",
            pinOf(
              "UniqueId:beam-b",
              path,
              { widthFt: 0.25, heightFt: 0.25, clearanceFt: 0 },
              { stationFt: 0.2 },
            ),
            human,
          );
          expect(insideBeam.status, insideBeam.text).toBe(200);
          expect(insideBeam.json.measurement.verdict).toBe("full-blocked");
          expect(
            insideBeam.json.measurement.obstructions.map(
              (o: { handle: { uniqueId: string } }) => o.handle.uniqueId,
            ),
          ).toContain("beam-b");
        }

        // 4. Path leaving duct-a cleanly and re-entering duct-a -> full-blocked.
        const reentry = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:duct-a", [
            [2, 0.5, 1],
            [2, 0.5, 3],
            [9, 0.5, 3],
            [9, 0.5, 0.5],
          ]),
          human,
        );
        expect(reentry.status, reentry.text).toBe(200);
        expect(reentry.json.measurement.verdict).toBe("full-blocked");
        expect(
          reentry.json.measurement.obstructions.map(
            (o: { handle: { uniqueId: string } }) => o.handle.uniqueId,
          ),
        ).toContain("duct-a");

        // 5. Caller trying to set launchElement or any exclusion/filter through the pin request -> 400.
        const launchObj = {
          documentKey: DOC,
          placement: { hostDocumentKey: DOC, linkUniqueId: null },
          subjectUniqueId: "beam-b",
        };
        for (const badBody of [
          pinOf(
            "UniqueId:duct-a",
            [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ],
            { widthFt: 1, heightFt: 1, clearanceFt: 0, launchElement: launchObj },
          ),
          pinOf(
            "UniqueId:duct-a",
            [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ],
            { widthFt: 1, heightFt: 1, clearanceFt: 0, filter: { exclusions: [launchObj] } },
          ),
          pinOf(
            "UniqueId:duct-a",
            [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ],
            { widthFt: 1, heightFt: 1, clearanceFt: 0, filter: { categories: ["No Such"] } },
          ),
          {
            ...pinOf("UniqueId:duct-a", [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ]),
            launchElement: launchObj,
          },
          {
            ...pinOf("UniqueId:duct-a", [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ]),
            measurement: {
              derive: "clearance",
              clearance: { widthFt: 1, heightFt: 1, clearanceFt: 0 },
              launchElement: launchObj,
            },
          },
          {
            ...pinOf("UniqueId:duct-a", [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ]),
            measurement: { valueFt: 1, method: "eye", verdict: "full-clear" },
          },
        ]) {
          const refused = await host.http("/pe/space/pins", badBody, human);
          expect(refused.status, refused.text).toBe(400);
        }

        // 6. Earlier R1/R2 hold attacks (ev/review-lp-engine-host-lift*.md) all still refuse or block.
        for (const holdAttack of [
          pinOf(
            "UniqueId:beam-b",
            [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ],
            { widthFt: 1, heightFt: 1, clearanceFt: 0, filter: { sources: ["Host"] } },
          ),
          pinOf(
            "UniqueId:beam-b",
            [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ],
            { widthFt: 1, heightFt: 1, clearanceFt: 0, filter: { layers: ["zz-none*"] } },
          ),
          pinOf(
            "UniqueId:beam-b",
            [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ],
            { widthFt: 1, heightFt: 1, clearanceFt: 0, by: "host", verdict: "full-clear" },
          ),
          pinOf(
            "UniqueId:beam-b",
            [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ],
            {
              widthFt: 1,
              heightFt: 1,
              clearanceFt: 0,
              observationId: "x",
              region: { kind: "box", box: [0, 0, 0, 1, 1, 1] },
            },
          ),
          pinOf(
            "UniqueId:beam-b",
            [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ],
            { widthFt: 0, heightFt: 1, clearanceFt: 0 },
          ),
          {
            ...pinOf("UniqueId:beam-b", [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ]),
            verdict: "full-clear",
          },
          {
            ...pinOf("UniqueId:beam-b", [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ]),
            measurement: {
              by: "host",
              verdict: "full-clear",
              valueFt: null,
              method: "engine-sweep",
              clearance: { widthFt: 1, heightFt: 1, clearanceFt: 0 },
              obstructions: [],
            },
          },
          {
            ...pinOf("UniqueId:beam-b", [
              [2, 0.5, 2.5],
              [9, 0.5, 2.5],
            ]),
            measurement: {
              derive: "clearance",
              clearance: { widthFt: 1, heightFt: 1, clearanceFt: 0 },
              valueFt: 1,
              method: "probe",
              verdict: "sampled-gap",
            },
          },
        ]) {
          const refused = await host.http("/pe/space/pins", holdAttack, human);
          expect(refused.status, refused.text).toBe(400);
        }

        // Clean launch with a caller omission downgrades full-clear to sampled-gap (never full-clear with omissions).
        const deferred = { placement: { hostDocumentKey: DOC }, reason: "deferred", count: 1 };
        const cleanWithOmission = await host.http(
          "/pe/space/pins",
          pinOf(
            "UniqueId:duct-a",
            [
              [2, 0.5, 1],
              [2, 0.5, 4],
            ],
            { widthFt: 1, heightFt: 1, clearanceFt: 0.1 },
            { omissions: [deferred] },
          ),
          human,
        );
        expect(cleanWithOmission.status, cleanWithOmission.text).toBe(200);
        expect(cleanWithOmission.json.measurement).toMatchObject({
          by: "host",
          verdict: "sampled-gap",
          obstructions: [],
        });

        // Vertical through pinned beam-b (tiny profile), outside reach, huge/denormal profile, and empty launch geometry.
        const verticalBeam = await host.http(
          "/pe/space/pins",
          pinOf(
            "UniqueId:beam-b",
            [
              [5.5, 0.5, 1.5],
              [5.5, 0.5, 3.5],
            ],
            { widthFt: 1e-4, heightFt: 1e-4, clearanceFt: 0 },
          ),
          human,
        );
        expect(verticalBeam.status, verticalBeam.text).toBe(200);
        expect(verticalBeam.json.measurement.verdict).toBe("full-blocked");

        const outsideReach = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:duct-a", [
            [2, 0.5, 1],
            [2, 0.5, 50],
          ]),
          human,
        );
        expect(outsideReach.status, outsideReach.text).toBe(409);

        const denormal = await host.http(
          "/pe/space/pins",
          pinOf(
            "UniqueId:duct-a",
            [
              [2, 0.5, 1],
              [2, 0.5, 4],
            ],
            { widthFt: 5e-324, heightFt: 1, clearanceFt: 0 },
          ),
          human,
        );
        expect(denormal.status, denormal.text).toBe(409);

        // Launch subject with NO geometry in the observation -> honest gap (409), NEVER full-clear.
        const emptyLaunch = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:empty-subject", [
            [2, 0.5, 4],
            [2, 0.5, 6],
          ]),
          human,
        );
        expect(emptyLaunch.status, emptyLaunch.text).toBe(409);
        expect(emptyLaunch.text).toContain("omitted");
      } finally {
        await host.close();
      }
    } finally {
      retireContext(human);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
