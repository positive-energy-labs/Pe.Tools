/**
 * Pin & space.query launch-element start-cap proofs (w2-pin-self-blocked / r-host-derive-filter-launders).
 * Zero mocks: real desktop host (real `pe.db`, real CAS, real HTTP `/pe/space/pins` and `/call`), real built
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

const CLEAN_UP: number[][] = [
  [2, 0.5, 1],
  [2, 0.5, 4],
];
const CLEAN_OBLIQUE: number[][] = [
  [2.5, -2.6645352591003757e-15, 0.9503864579567542],
  [2.0, -0.026600973027195884, 2.8369166351296524],
];
const LIVE_CROSSING: number[][] = [
  [5.500000000000005, -2.6645352591003757e-15, 0.9503864579567542],
  [4.999999999999999, -0.026600973027195884, 2.8369166351296524],
];
const THROUGH_BEAM: number[][] = [
  [2, 0.5, 2.5],
  [9, 0.5, 2.5],
];
const INSIDE_BEAM_PATHS: number[][][] = [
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
];
const REENTRY: number[][] = [
  [2, 0.5, 1],
  [2, 0.5, 3],
  [9, 0.5, 3],
  [9, 0.5, 0.5],
];
const UNIT = { widthFt: 1, heightFt: 1, clearanceFt: 0 };
const obsIds = (obstructions: Array<{ handle: { uniqueId: string } }>) =>
  obstructions.map((o) => o.handle.uniqueId);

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

describe("space pin and space.query launch-element start-cap exemption", () => {
  test("clean launch clears without self-blocking; every penetration, re-entry, non-contact and caller laundering attack still blocks or refuses", async () => {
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
        const basis = { key: DOC, source: DOC, fence: FENCE, revision: 3 };
        const subjectOf = (subjectUniqueId: string) => ({
          documentKey: DOC,
          placement: { hostDocumentKey: DOC, linkUniqueId: null },
          subjectUniqueId,
        });

        const pinOf = (
          subject: string,
          path: number[][],
          clearance: Record<string, unknown> = UNIT,
          extra: Record<string, unknown> = {},
        ) => ({
          selection: { basis, observationId },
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

        // 1a–c. Clean exits from duct-a -> full-clear; live j5w crossing into beam-b -> full-blocked naming ONLY beam-b.
        const cleanUp = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:duct-a", CLEAN_UP, { ...UNIT, clearanceFt: 0.1 }),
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

        const cleanOblique = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:duct-a", CLEAN_OBLIQUE),
          human,
        );
        expect(cleanOblique.status, cleanOblique.text).toBe(200);
        expect(cleanOblique.json.measurement).toMatchObject({
          by: "host",
          verdict: "full-clear",
          valueFt: null,
          obstructions: [],
        });

        const crossingHit = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:duct-a", LIVE_CROSSING),
          human,
        );
        expect(crossingHit.status, crossingHit.text).toBe(200);
        expect(crossingHit.json.measurement.verdict).toBe("full-blocked");
        expect(obsIds(crossingHit.json.measurement.obstructions)).toEqual(["beam-b"]);

        // 2. Path through pinned beam-b starting outside -> full-blocked.
        const outsideThroughBeam = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:beam-b", THROUGH_BEAM),
          human,
        );
        expect(outsideThroughBeam.status, outsideThroughBeam.text).toBe(200);
        expect(outsideThroughBeam.json.measurement.verdict).toBe("full-blocked");
        expect(obsIds(outsideThroughBeam.json.measurement.obstructions)).toContain("beam-b");

        // 3. Path starting inside beam-b (or entry face going inward) -> full-blocked.
        for (const path of INSIDE_BEAM_PATHS) {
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
          expect(obsIds(insideBeam.json.measurement.obstructions)).toContain("beam-b");
        }

        // 4. Path leaving duct-a cleanly and re-entering duct-a -> full-blocked.
        const reentry = await host.http("/pe/space/pins", pinOf("UniqueId:duct-a", REENTRY), human);
        expect(reentry.status, reentry.text).toBe(200);
        expect(reentry.json.measurement.verdict).toBe("full-blocked");
        expect(obsIds(reentry.json.measurement.obstructions)).toContain("duct-a");

        // 5–6. Caller setting launchElement, filters, or R1/R2 hold attacks on pin requests -> 400.
        const beamSubject = subjectOf("beam-b");
        for (const badBody of [
          pinOf("UniqueId:duct-a", THROUGH_BEAM, { ...UNIT, launchElement: beamSubject }),
          pinOf("UniqueId:duct-a", THROUGH_BEAM, {
            ...UNIT,
            filter: { exclusions: [beamSubject] },
          }),
          pinOf("UniqueId:duct-a", THROUGH_BEAM, { ...UNIT, filter: { categories: ["No Such"] } }),
          pinOf("UniqueId:beam-b", THROUGH_BEAM, { ...UNIT, filter: { sources: ["Host"] } }),
          pinOf("UniqueId:beam-b", THROUGH_BEAM, { ...UNIT, filter: { layers: ["zz-none*"] } }),
          pinOf("UniqueId:beam-b", THROUGH_BEAM, { ...UNIT, by: "host", verdict: "full-clear" }),
          pinOf("UniqueId:beam-b", THROUGH_BEAM, {
            ...UNIT,
            observationId: "x",
            region: { kind: "box", box: [0, 0, 0, 1, 1, 1] },
          }),
          pinOf("UniqueId:beam-b", THROUGH_BEAM, { widthFt: 0, heightFt: 1, clearanceFt: 0 }),
          { ...pinOf("UniqueId:duct-a", THROUGH_BEAM), launchElement: beamSubject },
          { ...pinOf("UniqueId:beam-b", THROUGH_BEAM), verdict: "full-clear" },
          {
            ...pinOf("UniqueId:duct-a", THROUGH_BEAM),
            measurement: { derive: "clearance", clearance: UNIT, launchElement: beamSubject },
          },
          {
            ...pinOf("UniqueId:duct-a", THROUGH_BEAM),
            measurement: { valueFt: 1, method: "eye", verdict: "full-clear" },
          },
          {
            ...pinOf("UniqueId:beam-b", THROUGH_BEAM),
            measurement: {
              by: "host",
              verdict: "full-clear",
              valueFt: null,
              method: "engine-sweep",
              clearance: UNIT,
              obstructions: [],
            },
          },
          {
            ...pinOf("UniqueId:beam-b", THROUGH_BEAM),
            measurement: {
              derive: "clearance",
              clearance: UNIT,
              valueFt: 1,
              method: "probe",
              verdict: "sampled-gap",
            },
          },
        ]) {
          const refused = await host.http("/pe/space/pins", badBody, human);
          expect(refused.status, refused.text).toBe(400);
        }

        // Omissions downgrade clean launch full-clear to sampled-gap; vertical tiny through beam blocks;
        // outside-reach, denormal profile, and empty launch geometry all refuse (409).
        const deferred = { placement: { hostDocumentKey: DOC }, reason: "deferred", count: 1 };
        const cleanWithOmission = await host.http(
          "/pe/space/pins",
          pinOf(
            "UniqueId:duct-a",
            CLEAN_UP,
            { ...UNIT, clearanceFt: 0.1 },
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
        expect([verticalBeam.status, verticalBeam.json.measurement.verdict]).toEqual([
          200,
          "full-blocked",
        ]);
        expect(
          (
            await host.http(
              "/pe/space/pins",
              pinOf("UniqueId:duct-a", [
                [2, 0.5, 1],
                [2, 0.5, 50],
              ]),
              human,
            )
          ).status,
        ).toBe(409);
        expect(
          (
            await host.http(
              "/pe/space/pins",
              pinOf("UniqueId:duct-a", CLEAN_UP, { widthFt: 5e-324, heightFt: 1, clearanceFt: 0 }),
              human,
            )
          ).status,
        ).toBe(409);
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

        // 7. Direct space.query (both clearance and sweep) with caller-chosen launchElement:
        //    geometric start-cap exit clears; cases 2–4 and any element whose surface p[0] is not
        //    on stay full-blocked; missing launch geometry returns an honest omitted gap.
        const sweepRegion = { kind: "box", box: [-4, -8, -4, 16, 12, 10] };
        const askDirect = async (
          kind: "clearance" | "sweep",
          polyline: number[][],
          profile: { widthFt: number; heightFt: number; clearanceFt: number },
          launchUniqueId: string,
        ) => {
          const payload = { ...profile, polyline, launchElement: subjectOf(launchUniqueId) };
          const question =
            kind === "clearance"
              ? { kind: "clearance", clearance: payload }
              : { kind: "sweep", sweep: { ...payload, region: sweepRegion } };
          const res = await host.http(
            "/call",
            { key: "space.query", request: { observationId, basis, question } },
            human,
          );
          expect(res.status, res.text).toBe(200);
          return res.json as {
            status: string;
            gap: { kind: string } | null;
            answer: {
              verdict: string;
              obstructions: Array<{ handle: { uniqueId: string } }>;
            } | null;
          };
        };

        for (const kind of ["clearance", "sweep"] as const) {
          const qClean = await askDirect(kind, CLEAN_UP, { ...UNIT, clearanceFt: 0.1 }, "duct-a");
          expect([qClean.status, qClean.answer?.verdict, qClean.answer?.obstructions]).toEqual([
            "answered",
            "full-clear",
            [],
          ]);

          // Case 2: through beam-b starting outside (p[0] not on beam-b) -> full-blocked.
          const qOutside = await askDirect(kind, THROUGH_BEAM, UNIT, "beam-b");
          expect([qOutside.status, qOutside.answer?.verdict]).toEqual(["answered", "full-blocked"]);
          expect(obsIds(qOutside.answer!.obstructions)).toContain("beam-b");

          // Naming beam-b when p[0] lies on duct-a (not beam-b's surface) grants zero exemption.
          const qWrongSurface = await askDirect(kind, LIVE_CROSSING, UNIT, "beam-b");
          expect([qWrongSurface.status, qWrongSurface.answer?.verdict]).toEqual([
            "answered",
            "full-blocked",
          ]);
          expect(obsIds(qWrongSurface.answer!.obstructions)).toEqual(
            expect.arrayContaining(["beam-b", "duct-a"]),
          );

          // Case 3: starting inside beam-b (or entry face going inward) -> full-blocked.
          for (const path of INSIDE_BEAM_PATHS) {
            const qInside = await askDirect(
              kind,
              path,
              { widthFt: 0.25, heightFt: 0.25, clearanceFt: 0 },
              "beam-b",
            );
            expect([qInside.status, qInside.answer?.verdict]).toEqual(["answered", "full-blocked"]);
            expect(obsIds(qInside.answer!.obstructions)).toContain("beam-b");
          }

          // Case 4: leaving duct-a cleanly and re-entering duct-a -> full-blocked.
          const qReentry = await askDirect(kind, REENTRY, UNIT, "duct-a");
          expect([qReentry.status, qReentry.answer?.verdict]).toEqual(["answered", "full-blocked"]);
          expect(obsIds(qReentry.answer!.obstructions)).toContain("duct-a");

          // Missing geometry for caller-chosen launchElement -> honest omitted gap, never full-clear.
          const qEmpty = await askDirect(
            kind,
            [
              [2, 0.5, 4],
              [2, 0.5, 6],
            ],
            UNIT,
            "empty-subject",
          );
          expect([qEmpty.status, qEmpty.gap?.kind]).toEqual(["gap", "omitted"]);
        }
      } finally {
        await host.close();
      }
    } finally {
      retireContext(human);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
