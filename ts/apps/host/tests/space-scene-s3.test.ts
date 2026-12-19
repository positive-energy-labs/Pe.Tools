/**
 * Slice 3 host proofs (real desktop host, real SQLite, real Release Pe.Space.Runner, scripted wire):
 * 1. `rev-s1-compose-gap-502`: a compose refusal over multi-capture EvidenceSet returns HTTP 200
 *    recoverable `status: "gap"`, NEVER HTTP 502 `space.runner-invalid`.
 * 2. Host-owned `NeededFocus` live acquisition (zero web `captureOnce`, zero unused PSC1 picture
 *    staged by capture) and initial read limits.
 * 3. Live `overview` -> `meshes` upgrade composes cleanly without overview blocking meshes.
 */
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { RUNNER_BINARY, encodeSolidBoxChunk, type Aabb } from "./space-fixtures.ts";
import { bootSpaceHost } from "./space-host.ts";
import { DOC, FENCE, hostSource, snapshotOf, stage } from "./space-snapshot-fixtures.ts";

const BOX_FOCUS: Aabb = { minX: 0, minY: 0, minZ: 0, maxX: 2, maxY: 2, maxZ: 2 };
const REACH_WIDE: Aabb = { minX: -10, minY: -10, minZ: -10, maxX: 12, maxY: 12, maxZ: 12 };
const focusSubject = (uid: string) => ({
  documentKey: DOC,
  placement: { hostDocumentKey: DOC, linkUniqueId: null },
  subjectUniqueId: uid,
});

describe("Slice 3: compose gap recovery, host NeededFocus, initial read limits", () => {
  test("rev-s1-compose-gap-502: compose refusal returns HTTP 200 gap, never 502", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-s3-compose-gap-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    const ductA1 = encodeSolidBoxChunk({
      docKey: DOC,
      elementId: 101,
      uniqueId: "duct-conflict",
      category: "Ducts",
      box: BOX_FOCUS,
    });
    const ductA2 = encodeSolidBoxChunk({
      docKey: DOC,
      elementId: 101,
      uniqueId: "duct-conflict",
      category: "Ducts",
      // Different geometry under the exact same ObservationKey -> Compose fails closed!
      box: { minX: 0, minY: 0, minZ: 0, maxX: 3, maxY: 2, maxZ: 2 },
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

      const s1 = stage(host.stateDir, {
        snapshot: snapshotOf({
          token: "s1",
          revision: 9,
          observedAt: "2026-12-17T10:00:00Z",
          reach: REACH_WIDE,
          sources: [hostSource(9)],
          placed: [
            {
              sourceIndex: 0,
              elements: [
                {
                  elementId: 101,
                  subjectUniqueId: "duct-conflict",
                  chunkSha256: ductA1.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: BOX_FOCUS,
                  category: "Ducts",
                },
              ],
            },
          ],
          chunks: [ductA1.ref],
        }),
        chunks: [ductA1.chunk.bytes],
      });
      nextReply = { evidence: { documentKey: DOC, staging: s1.receipt } };
      expect(
        (await call("revit.detail.space-scene", { uniqueIds: ["duct-conflict"] })).status,
      ).toBe(200);

      const s2 = stage(host.stateDir, {
        snapshot: snapshotOf({
          token: "s2",
          revision: 9,
          observedAt: "2026-12-17T10:01:00Z",
          reach: REACH_WIDE,
          sources: [hostSource(9)],
          placed: [
            {
              sourceIndex: 0,
              elements: [
                {
                  elementId: 101,
                  subjectUniqueId: "duct-conflict",
                  chunkSha256: ductA2.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: { minX: 0, minY: 0, minZ: 0, maxX: 3, maxY: 2, maxZ: 2 },
                  category: "Ducts",
                },
              ],
            },
          ],
          chunks: [ductA2.ref],
        }),
        chunks: [ductA2.chunk.bytes],
      });
      nextReply = { evidence: { documentKey: DOC, staging: s2.receipt } };
      expect(
        (await call("revit.detail.space-scene", { uniqueIds: ["duct-conflict"] })).status,
      ).toBe(200);

      // Replaying over both captures at the same BasisId triggers Compose refusal -> MUST be HTTP 200 gap, never 502!
      const queried = await call("space.query", {
        documentKey: DOC,
        basis: { key: DOC, source: DOC, fence: FENCE, revision: 9 },
        question: { kind: "census", census: { box: [0, 0, 0, 2, 2, 2] } },
      });
      expect(queried.status, queried.text).toBe(200);
      expect(queried.json.status).toBe("gap");
      expect(queried.json.gap.kind).toBe("invalid-snapshot");
    } finally {
      await host.close();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  test("a large cold picture gets one finite initial budget even when replay replans the focus", async () => {
    const stateRoot = join(tmpdir(), `pe-s3-replan-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    const focus = Array.from({ length: 801 }, (_, i) => focusSubject(`missing-${i}`));
    const requests: unknown[] = [];
    const host = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      reply: (key, body) => {
        if (key !== "revit.detail.space-scene") return null;
        requests.push(body);
        // A partial observation leaves one subject unknown. The real runner requests
        // it in a fresh acquisition round, without a slice-budget continuation.
        const observed = requests.length === 1 ? focus.slice(0, -1) : focus.slice(-1);
        const staged = stage(host.stateDir, {
          snapshot: {
            ...snapshotOf({
              token: randomUUID(),
              revision: 9,
              observedAt: "2026-12-17T10:00:00Z",
              reach: REACH_WIDE,
              sources: [hostSource(9)],
              placed: [],
              chunks: [],
            }),
            searches: [],
            focusReadings: observed.map((subject) => ({ subject, status: "confirmed-absent" })),
          },
        });
        return { evidence: { documentKey: DOC, staging: staged.receipt } };
      },
    });
    try {
      const answer = await host.http(
        "/call",
        {
          key: "space.query",
          request: {
            documentKey: DOC,
            question: {
              kind: "scene",
              scene: { focus, contextPaddingFt: 5, contextRepresentation: "overview" },
            },
          },
        },
        human,
        { document: DOC },
      );
      expect(answer.status, answer.text).toBe(200);
      expect(requests).toMatchObject([
        {
          uniqueIds: expect.arrayContaining(["missing-0", "missing-800"]),
          sliceMaxElements: 800,
          sliceMaxMilliseconds: 60_000,
        },
        { uniqueIds: ["missing-800"], sliceMaxElements: 64, sliceMaxMilliseconds: 4_000 },
      ]);
      expect(answer.json.gap.kind).toBe("omitted");
    } finally {
      await host.close();
      retireContext(human);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 30000);

  test("host fulfills NeededFocus with a bounded read, stages no unused PSC1, and upgrades overview -> meshes", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-s3-focus-slice-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    const duct = encodeSolidBoxChunk({
      docKey: DOC,
      elementId: 201,
      uniqueId: "duct-focus",
      category: "Ducts",
      box: BOX_FOCUS,
    });

    const requests: Array<Record<string, unknown>> = [];

    const host = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      reply: (key, body) => {
        if (key !== "revit.detail.space-scene") return null;
        const req = body as Record<string, unknown>;
        requests.push(req);

        if (req.contextRepresentation === "overview") {
          const ov = stage(host.stateDir, {
            snapshot: {
              ...snapshotOf({
                token: `ov-${requests.length}`,
                revision: 9,
                observedAt: `2026-12-17T10:0${requests.length}:00Z`,
                reach: REACH_WIDE,
                sources: [hostSource(9)],
                placed: [
                  {
                    sourceIndex: 0,
                    elements: [
                      {
                        elementId: 201,
                        subjectUniqueId: "duct-focus",
                        outcome: "approximate",
                        reason: "unsupported",
                        hostBox: BOX_FOCUS,
                        category: "Ducts",
                      },
                    ],
                  },
                ],
                chunks: [],
              }),
              searches: [
                {
                  boxes: [REACH_WIDE],
                  detail: "outline",
                  rules: {
                    sources: ["Host"],
                    categories: [],
                    kinds: ["Solid", "Mesh"],
                    layers: [],
                    exclusions: [],
                    acquisitionRequested: false,
                  },
                  omissions: [],
                },
              ],
              focusReadings: [
                { subject: focusSubject("duct-focus"), status: "present", bounds: BOX_FOCUS },
              ],
            },
          });
          // Notice: zero scene.psc1 staged on capture!
          expect(ov.receipt.scene).toBeUndefined();
          return {
            scene: { completeness: { complete: true, deferredCandidates: 0, limitReason: null } },
            evidence: { documentKey: DOC, staging: ov.receipt },
          };
        }

        const snap = stage(host.stateDir, {
          snapshot: {
            ...snapshotOf({
              token: "mesh-3",
              revision: 9,
              observedAt: "2026-12-17T10:13:00Z",
              reach: REACH_WIDE,
              sources: [hostSource(9)],
              placed: [
                {
                  sourceIndex: 0,
                  elements: [
                    {
                      elementId: 201,
                      subjectUniqueId: "duct-focus",
                      chunkSha256: duct.ref.sha256,
                      outcome: "acquired",
                      reason: "none",
                      hostBox: BOX_FOCUS,
                      category: "Ducts",
                    },
                  ],
                },
              ],
              chunks: [duct.ref],
            }),
            searches: [
              {
                boxes: [REACH_WIDE],
                detail: "mesh",
                rules: {
                  sources: ["Host"],
                  categories: [],
                  kinds: ["Solid", "Mesh"],
                  layers: [],
                  exclusions: [],
                  acquisitionRequested: true,
                },
                omissions: [],
              },
            ],
            focusReadings: [
              { subject: focusSubject("duct-focus"), status: "present", bounds: BOX_FOCUS },
            ],
          },
          chunks: [duct.chunk.bytes],
        });
        expect(snap.receipt.scene).toBeUndefined();
        return {
          scene: {
            completeness: {
              complete: true,
              deferredCandidates: 0,
              limitReason: null,
            },
          },
          evidence: { documentKey: DOC, staging: snap.receipt },
        };
      },
    });
    try {
      const call = (key: string, request: unknown) =>
        host.http("/call", { key, request }, human, { document: DOC });

      // 1. First ask: live overview scene with zero prior captures -> host acquires focus at overview once!
      const ovAns = await call("space.query", {
        documentKey: DOC,
        question: {
          kind: "scene",
          scene: {
            focus: [focusSubject("duct-focus")],
            contextPaddingFt: 5,
            contextRepresentation: "overview",
          },
        },
      });
      expect(ovAns.status, ovAns.text).toBe(200);
      expect(ovAns.json.status).toBe("answered");
      expect(ovAns.json.answer.artifact.scene.completeness.class).toBe("approximate");
      expect(requests).toHaveLength(1);
      expect(requests[0]!.uniqueIds).toEqual(["duct-focus"]);
      expect(requests[0]!.contextRepresentation).toBe("overview");

      // Projected PSC1 bytes are served HTTP 200 even though capture staged zero PSC1 bytes!
      const ovBytes = await host.get(
        `/pe/space/scenes/${ovAns.json.answer.artifact.id}/artifact`,
        human,
      );
      expect(ovBytes.status).toBe(200);

      // 2. Second ask: upgrade same focus to meshes -> host fulfills NeededFocus(meshes).
      const meshAns = await call("space.query", {
        documentKey: DOC,
        question: {
          kind: "scene",
          scene: {
            focus: [focusSubject("duct-focus")],
            contextPaddingFt: 5,
            contextRepresentation: "meshes",
          },
        },
      });
      expect(meshAns.status, meshAns.text).toBe(200);
      expect(meshAns.json.status).toBe("answered");
      expect(meshAns.json.answer.artifact.scene.completeness.class).toBe("exact");
      expect(requests).toHaveLength(2);
      expect(requests[1]!.uniqueIds).toEqual(["duct-focus"]);
      expect(requests[1]!.contextRepresentation).toBe("meshes");
      for (const first of requests) {
        expect(first.sliceMaxElements).toBe(800);
        expect(first.sliceMaxMilliseconds).toBe(60_000);
        expect(first.yieldOnLimit).toBe(true);
      }

      // 3. Third ask: repeat meshes -> zero new Revit calls!
      const repeat = await call("space.query", {
        documentKey: DOC,
        question: {
          kind: "scene",
          scene: {
            focus: [focusSubject("duct-focus")],
            contextPaddingFt: 5,
            contextRepresentation: "meshes",
          },
        },
      });
      expect(repeat.status).toBe(200);
      expect(repeat.json.status).toBe("answered");
      expect(requests).toHaveLength(2);
    } finally {
      await host.close();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  test("J0-frame: budget-stopped capture answers in 1 round and system switch scopes replaySet", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-s3-j0-frame-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    const boxEx: Aabb = { minX: 200, minY: 200, minZ: 0, maxX: 202, maxY: 202, maxZ: 2 };
    const reachEx: Aabb = { minX: 190, minY: 190, minZ: -10, maxX: 212, maxY: 212, maxZ: 12 };
    const requests: Array<Record<string, unknown>> = [];

    const host = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      reply: (key, body) => {
        if (key !== "revit.detail.space-scene") return null;
        const req = body as Record<string, unknown>;
        requests.push(req);
        const isEx = Array.isArray(req.uniqueIds) && req.uniqueIds.includes("ex-focus");
        const uid = isEx ? "ex-focus" : "sa-focus";
        const box = isEx ? boxEx : BOX_FOCUS;
        const reach = isEx ? reachEx : REACH_WIDE;
        const staged = stage(host.stateDir, {
          snapshot: {
            ...snapshotOf({
              token: `${isEx ? "ex" : "sa"}-${requests.length}`,
              revision: 9,
              observedAt: `2026-12-17T10:2${requests.length}:00Z`,
              reach,
              sources: [hostSource(9)],
              placed: [
                {
                  sourceIndex: 0,
                  elements: [
                    {
                      elementId: isEx ? 302 : 301,
                      subjectUniqueId: uid,
                      outcome: "approximate",
                      reason: "unsupported",
                      hostBox: box,
                      category: "Ducts",
                    },
                  ],
                },
              ],
              chunks: [],
            }),
            searches: [
              {
                boxes: [reach],
                detail: "outline",
                rules: {
                  sources: ["Host"],
                  categories: [],
                  kinds: ["Solid", "Mesh"],
                  layers: [],
                  exclusions: [],
                  acquisitionRequested: false,
                },
                omissions: [
                  { placement: { hostDocumentKey: DOC, linkUniqueId: null }, reason: "deferred" },
                ],
              },
            ],
            coverage: [
              {
                placement: { hostDocumentKey: DOC, linkUniqueId: null },
                reason: "deferred",
                count: 42,
              },
            ],
            focusReadings: [{ subject: focusSubject(uid), status: "present", bounds: box }],
          },
        });
        return {
          scene: {
            completeness: {
              complete: false,
              deferredCandidates: 42,
              limitReason: "acquisition-budget",
            },
          },
          evidence: { documentKey: DOC, staging: staged.receipt },
        };
      },
    });
    try {
      const call = (key: string, request: unknown) =>
        host.http("/call", { key, request }, human, { document: DOC });

      // 1. Budget-stopped SA capture answers in 1 round (no duplicate re-plan round!).
      const sa = await call("space.query", {
        documentKey: DOC,
        question: {
          kind: "scene",
          scene: {
            focus: [focusSubject("sa-focus")],
            contextPaddingFt: 10,
            contextRepresentation: "overview",
          },
        },
      });
      expect(sa.status, sa.text).toBe(200);
      expect(sa.json.status).toBe("answered");
      expect(requests).toHaveLength(1);
      expect(sa.json.provenance.observationIds).toHaveLength(1);

      // 2. Switch to disjoint EX system: captures once and scopes replaySet to ONLY EX's snapshot!
      const ex = await call("space.query", {
        documentKey: DOC,
        question: {
          kind: "scene",
          scene: {
            focus: [focusSubject("ex-focus")],
            contextPaddingFt: 10,
            contextRepresentation: "overview",
          },
        },
      });
      expect(ex.status, ex.text).toBe(200);
      expect(ex.json.status).toBe("answered");
      expect(requests).toHaveLength(2);
      expect(ex.json.provenance.observationIds).toHaveLength(1);
      expect(ex.json.provenance.observationIds[0]).not.toBe(sa.json.provenance.observationIds[0]);
    } finally {
      await host.close();
      retireContext(human);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
