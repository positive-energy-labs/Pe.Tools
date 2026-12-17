/**
 * Strict unexempted pin & space.query sweep proofs (r-pin-launch-thin-smuggle / r-host-derive-filter-launders /
 * r-sweep-enclosed-zero-distance). Zero mocks: real desktop host (real `pe.db`, real CAS, real HTTP
 * `/pe/space/pins` and `/call`), real built `Pe.Space.Runner`, using the J5 `duct-a` + `beam-b` world.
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

const FREE_AIR: number[][] = [
  [2, 0.5, 1.7],
  [2, 0.5, 4],
];
const ON_DUCT: number[][] = [
  [2, 0.5, 1],
  [2, 0.5, 4],
];
const INSIDE_DUCT: number[][] = [
  [2, 0.5, 0.5],
  [2, 0.5, 4],
];
const THROUGH_BEAM: number[][] = [
  [2, 0.5, 2.5],
  [9, 0.5, 2.5],
];
const UNIT = { widthFt: 1, heightFt: 1, clearanceFt: 0 };
const obsIds = (obstructions: Array<{ handle: { uniqueId: string } }>) =>
  obstructions.map((o) => o.handle.uniqueId);

function psc1For(uniqueIds: readonly string[]) {
  const json = new TextEncoder().encode(
    JSON.stringify({
      evidence: { documentKey: DOC, revision: 3, sources: [hostSource(3)] },
      elements: uniqueIds.map((uniqueId) => ({ focus: true, handle: { uniqueId } })),
    }),
  );
  const bytes = new Uint8Array(8 + json.byteLength + 12);
  bytes.set([0x50, 0x53, 0x43, 0x31]);
  new DataView(bytes.buffer).setInt32(4, json.byteLength, true);
  bytes.set(json, 8);
  return bytes;
}

describe("strict unexempted space pins and unknown-member refusal", () => {
  test("free-air pin clears; on/inside subject, thin-beam smuggle, enclosed burial and launchElement keys all block or refuse", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-space-pin-strict-${randomUUID()}`);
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
        const sceneBytes = psc1For(["duct-a", "beam-b"]);
        const staged = stage(host.stateDir, {
          snapshot: snapshotOf({
            token: "strict-world",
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
                ],
              },
            ],
            chunks: [ductA.ref, beamB.ref],
          }),
          chunks: [ductA.chunk.bytes, beamB.chunk.bytes],
          scene: sceneBytes,
        });
        pendingReply = {
          scene: { elements: 2 },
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

        // 1. Pin path starting in free air clear of duct-a -> full-clear with no exemption.
        const freeAir = await host.http(
          "/pe/space/pins",
          pinOf("UniqueId:duct-a", FREE_AIR, { ...UNIT, clearanceFt: 0.1 }),
          human,
        );
        expect(freeAir.status, freeAir.text).toBe(200);
        expect(freeAir.json.measurement).toMatchObject({
          by: "host",
          verdict: "full-clear",
          valueFt: null,
          method: "engine-sweep",
          obstructions: [],
        });

        // 2. Pin path starting on or inside duct-a -> full-blocked naming duct-a.
        for (const [path, clearance] of [
          [ON_DUCT, { ...UNIT, clearanceFt: 0.1 }],
          [INSIDE_DUCT, UNIT],
        ] as const) {
          const blocked = await host.http(
            "/pe/space/pins",
            pinOf("UniqueId:duct-a", path, clearance),
            human,
          );
          expect(blocked.status, blocked.text).toBe(200);
          expect(blocked.json.measurement.verdict).toBe("full-blocked");
          expect(obsIds(blocked.json.measurement.obstructions)).toContain("duct-a");
        }

        // 3. Root's thin-beam smuggle cases (c2, c4, c5, c6) -> full-blocked (never full-clear).
        for (const [subject, path, clearance, blocker] of [
          [
            "UniqueId:beam-b",
            [
              [5.5, 0.5, 3],
              [9, 0.5, 3.5],
            ],
            { widthFt: 2, heightFt: 2, clearanceFt: 0 },
            "beam-b",
          ],
          [
            "UniqueId:beam-b",
            [
              [5.05, 0.5, 3],
              [10, 0.5, 3.8],
            ],
            { widthFt: 3, heightFt: 3, clearanceFt: 0 },
            "beam-b",
          ],
          [
            "UniqueId:duct-a",
            [
              [2, 0.5, 1],
              [2, 4, 1.5],
            ],
            { widthFt: 2, heightFt: 2, clearanceFt: 0 },
            "duct-a",
          ],
          [
            "UniqueId:beam-b",
            [
              [5.5, 0.5, 3],
              [6.3, 0.5, 3.1],
              [6.3, 0.5, 6],
            ],
            { widthFt: 2, heightFt: 2, clearanceFt: 0 },
            "beam-b",
          ],
        ] as const) {
          const smuggle = await host.http(
            "/pe/space/pins",
            pinOf(subject, path as unknown as number[][], clearance),
            human,
          );
          expect(smuggle.status, smuggle.text).toBe(200);
          expect(smuggle.json.measurement.verdict).toBe("full-blocked");
          expect(smuggle.json.measurement.valueFt).toBeLessThan(0);
          expect(obsIds(smuggle.json.measurement.obstructions)).toContain(blocker);
        }

        // 4. Enclosed run inside beam-b reports honest negative burial depth (-0.5), never 0.
        const buried = await host.http(
          "/pe/space/pins",
          pinOf(
            "UniqueId:beam-b",
            [
              [5.2, 0.5, 2.5],
              [5.8, 0.5, 2.5],
            ],
            { widthFt: 0.01, heightFt: 0.01, clearanceFt: 0 },
            { stationFt: 0.2 },
          ),
          human,
        );
        expect(buried.status, buried.text).toBe(200);
        expect(buried.json.measurement).toMatchObject({
          by: "host",
          verdict: "full-blocked",
          valueFt: -0.5,
        });
        expect(buried.json.measurement.obstructions[0]).toMatchObject({
          distanceFt: -0.5,
          surfaceObservation: "enclosed-in-solid",
        });

        // 5. Caller launchElement, filters, and all R1/R2 hold attacks on pin requests -> 400.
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

        // Omissions downgrade free-air full-clear to sampled-gap; outside-reach and denormal refuse (409).
        const deferred = { placement: { hostDocumentKey: DOC }, reason: "deferred", count: 1 };
        const partial = await host.http(
          "/pe/space/pins",
          pinOf(
            "UniqueId:duct-a",
            FREE_AIR,
            { ...UNIT, clearanceFt: 0.1 },
            { omissions: [deferred] },
          ),
          human,
        );
        expect(partial.status, partial.text).toBe(200);
        expect(partial.json.measurement).toMatchObject({
          by: "host",
          verdict: "sampled-gap",
          obstructions: [],
        });
        expect(
          (
            await host.http(
              "/pe/space/pins",
              pinOf("UniqueId:duct-a", [
                [2, 0.5, 1.7],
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
              pinOf("UniqueId:duct-a", FREE_AIR, { widthFt: 5e-324, heightFt: 1, clearanceFt: 0 }),
              human,
            )
          ).status,
        ).toBe(409);

        // 6. Direct space.query clearance and sweep carrying launchElement (or unknown filter field)
        //    are refused by Pe.Space as unsupported-question (never silently ignored, runner stays up).
        const sweepRegion = { kind: "box", box: [-4, -8, -4, 16, 12, 10] };
        for (const question of [
          {
            kind: "clearance",
            clearance: { ...UNIT, polyline: FREE_AIR, launchElement: subjectOf("duct-a") },
          },
          {
            kind: "sweep",
            sweep: {
              ...UNIT,
              region: sweepRegion,
              polyline: FREE_AIR,
              launchElement: subjectOf("duct-a"),
            },
          },
          {
            kind: "clearance",
            clearance: { ...UNIT, polyline: FREE_AIR, filter: { launchElement: "duct-a" } },
          },
        ]) {
          const res = await host.http(
            "/call",
            { key: "space.query", request: { observationId, basis, question } },
            human,
          );
          expect(res.status, res.text).toBe(200);
          expect(res.json).toMatchObject({
            status: "gap",
            gap: { kind: "unsupported-question" },
            answer: null,
          });
          expect(String(res.json.gap.reason)).toContain("launchElement");
        }

        // Persistent --serve runner remains healthy after unknown-member refusals.
        const healthy = await host.http(
          "/call",
          {
            key: "space.query",
            request: {
              observationId,
              basis,
              question: { kind: "clearance", clearance: { ...UNIT, polyline: FREE_AIR } },
            },
          },
          human,
        );
        expect([healthy.status, healthy.json.status, healthy.json.answer?.verdict]).toEqual([
          200,
          "answered",
          "full-clear",
        ]);
      } finally {
        await host.close();
      }
    } finally {
      retireContext(human);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
