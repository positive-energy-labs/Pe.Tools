import { runHost } from "./run-helpers.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { sha256Hex } from "@pe/host-core";
import { builtinLocalCatalog, spaceQuestionExamples } from "@pe/host-contracts/operation-types";
import { findOpenSharedPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { eq } from "drizzle-orm";
import { mintContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";
import { RUNNER_BINARY, type Aabb } from "./space-fixtures.ts";
import {
  LINKED,
  DOC,
  FENCE,
  ROUTE,
  beam,
  direct,
  hostSource,
  linkedSources,
  occupiedSnapshot,
  scenePsc1,
  sha,
  snapshotOf,
  stage,
  withoutTimings,
} from "./space-snapshot-fixtures.ts";

type Box6 = [number, number, number, number, number, number];
const REGION: Box6 = [0, 0, 0, 32, 20, 12];
const shiftBox = ([a, b, c, d, e, f]: Box6, dx: number): Box6 => [a + dx, b, c, d + dx, e, f];
const shiftPoint = ([x, y, z]: number[], dx: number) => [x! + dx, y!, z!];

const QUESTIONS = {
  census: (dx: number) => ({ kind: "census", census: { box: shiftBox(REGION, dx) } }),
  slice: (dx: number, z0 = 6.5, z1 = 8.5) => ({
    kind: "slice",
    slice: { region: { kind: "box", box: shiftBox(REGION, dx) }, z0, z1, maxPieces: 50 },
  }),
  probe: (dx: number) => ({
    kind: "probe",
    probe: {
      region: { kind: "box", box: shiftBox(REGION, dx) },
      at: shiftPoint([15, 10, 4], dx),
      maxDistanceFt: 3.5,
      purpose: "Obstructions",
    },
  }),
  sweep: (dx: number) => ({
    kind: "sweep",
    sweep: {
      region: { kind: "box", box: shiftBox(REGION, dx) },
      polyline: [shiftPoint([2, 10, 7.5], dx), shiftPoint([30, 10, 7.5], dx)],
      widthFt: 1,
      heightFt: 1,
      clearanceFt: 0.25,
    },
  }),
  route: (dx: number) => ({
    kind: "route",
    route: {
      ...ROUTE,
      corridor: shiftBox(ROUTE.corridor as Box6, dx),
      from: { ...ROUTE.from, point: shiftPoint(ROUTE.from.point, dx) },
      to: { ...ROUTE.to, point: shiftPoint(ROUTE.to.point, dx) },
    },
  }),
} as const;
const KINDS = Object.keys(QUESTIONS) as Array<keyof typeof QUESTIONS>;
const OUTSIDE = (i: number) => 100 * (i + 1);

const evidenceDir = process.env.PE_J4_EVIDENCE_DIR;
const record = (name: string, value: unknown) => {
  if (!evidenceDir) return;
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(join(evidenceDir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
};

describe("J4 every Space kind: one dispatch, live acquire-on-miss, closed answers, History", () => {
  test("census, slice, probe, sweep and route from Pea and a Pod with Revit closed", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-space-every-kind-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    let occupiedId = "";
    let bandId = "";
    let pointId = "";
    const recorded: Record<string, Record<string, unknown>> = {};
    try {
      let pendingReply: unknown = null;
      const asked: Array<Record<string, number>> = [];
      const live = await bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: true,
        roster: () => LINKED,
        reply: (key, body) => {
          if (key !== "revit.detail.space-scene") return null;
          const bounds = (body as { bounds?: Record<string, number> }).bounds;
          if (!bounds) return pendingReply;
          expect(bounds.minX, "Scene.cs requires minX < maxX").toBeLessThan(bounds.maxX!);
          expect(bounds.minY, "Scene.cs requires minY < maxY").toBeLessThan(bounds.maxY!);
          expect(bounds.minZ, "Scene.cs requires minZ < maxZ").toBeLessThan(bounds.maxZ!);
          asked.push(bounds);
          const reach = bounds as unknown as Aabb;
          const staged = stage(live.stateDir, {
            snapshot: snapshotOf({
              token: "acquired",
              revision: 9,
              observedAt: occupiedId ? "2026-12-16T11:00:00Z" : "2026-12-16T10:00:00Z",
              reach,
              sources: linkedSources(),
              placed: [],
              chunks: [],
            }),
          });
          return { evidence: { documentKey: DOC, staging: staged.receipt } };
        },
      });
      try {
        const call = (key: string, request: unknown, extra?: Record<string, string>) =>
          live.http("/call", { key, request }, human, { document: DOC }, extra);
        const liveAsk = async (question: unknown) => {
          const res = await call("space.query", { documentKey: DOC, question });
          expect(res.status, res.text).toBe(200);
          return res.json as Record<string, any>;
        };

        const focusSceneGap = await liveAsk({
          kind: "scene",
          scene: {
            focus: [
              {
                documentKey: "doc-space-offline-link",
                placement: { hostDocumentKey: "another-host", linkUniqueId: "inst-rotated" },
                subjectUniqueId: "beam-shared",
              },
            ],
            contextPaddingFt: 15,
            contextRepresentation: "meshes",
          },
        });
        expect([
          focusSceneGap.status,
          focusSceneGap.gap?.kind,
          focusSceneGap.gap?.neededBox ?? null,
          focusSceneGap.provenance,
        ]).toEqual(["gap", "outside-reach", null, null]);
        expect(live.wire.keys(), "a foreign placement acquires nothing").toEqual([]);

        const firstQuestion = QUESTIONS.slice(-100);
        const firstAnswer = await liveAsk(firstQuestion);
        expect(asked, "first live ask captures the engine's slice band once").toEqual([
          { minX: -100, minY: 0, minZ: 6.5, maxX: -68, maxY: 20, maxZ: 8.5 },
        ]);
        expect(firstAnswer.status, JSON.stringify(firstAnswer.gap)).toBe("answered");
        expect(firstAnswer.provenance?.observationId).toMatch(/^[0-9a-f]{64}$/);
        bandId = firstAnswer.provenance.observationId;
        const wireAfterFirst = live.wire.count();
        const secondAnswer = await liveAsk(firstQuestion);
        expect([secondAnswer.status, secondAnswer.provenance?.observationId]).toEqual([
          "answered",
          firstAnswer.provenance.observationId,
        ]);
        expect(live.wire.count() - wireAfterFirst, "second live ask makes zero Revit calls").toBe(
          0,
        );

        const occupied = stage(live.stateDir, {
          snapshot: occupiedSnapshot(),
          chunks: [beam.chunk.bytes],
          scene: scenePsc1,
        });
        pendingReply = {
          scene: { elements: 1 },
          evidence: {
            documentKey: DOC,
            artifact: {
              id: sha(scenePsc1),
              url: `/pe/space/scenes/${sha(scenePsc1)}/artifact`,
              bytes: scenePsc1.byteLength,
            },
            staging: occupied.receipt,
          },
        };
        const focus = await call("revit.detail.space-scene", { elementIds: [1] });
        expect(focus.status, focus.text).toBe(200);
        occupiedId = focus.json.evidence.observationId;
        expect(occupiedId).toMatch(/^[0-9a-f]{64}$/);
        const chunks = peDbSchema.geometryChunk;
        const held = findOpenSharedPeDb(live.dbPath)
          ?.db.select()
          .from(chunks)
          .where(eq(chunks.sha, sha256Hex(beam.chunk.bytes)))
          .get();
        expect(held && sha(held.bytes), beam.ref.sha256).toBe(beam.ref.sha256);
        const blobs = readdirSync(join(live.stateDir, "blobs"), { recursive: true }) as string[];
        expect(
          blobs.some((name) => name.endsWith(sha(scenePsc1))),
          sha(scenePsc1),
        ).toBe(true);

        const wireAfterFocus = live.wire.count();
        for (const kind of KINDS) {
          const got = await liveAsk(QUESTIONS[kind](0));
          expect([got.kind, got.status, got.provenance?.observationId], kind).toEqual([
            kind,
            "answered",
            occupiedId,
          ]);
          recorded[kind] = got;
        }
        expect(live.wire.count() - wireAfterFocus, "covered asks ask Revit nothing").toBe(0);
        record("live-covered", recorded);

        const point = await live.http("/pe/history", { kind: "captured", document: DOC }, human);
        expect(point.status, point.text).toBe(200);
        pointId = point.json.id;

        const acquired: Record<string, unknown> = {};
        for (const [i, kind] of KINDS.entries()) {
          const question = QUESTIONS[kind](OUTSIDE(i));
          const dated = (
            await call("space.query", { documentKey: DOC, observationId: occupiedId, question })
          ).json;
          expect([dated.status, dated.gap?.kind], kind).toEqual(["gap", "outside-reach"]);
          const needed = dated.gap.neededBox;
          expect(needed, kind).toBeTruthy();
          const before = asked.length;
          const got = await liveAsk(question);
          expect(asked.slice(before), `${kind} acquires the engine's box once`).toEqual([needed]);
          expect([got.status, got.provenance?.observationId], kind).not.toEqual([
            "answered",
            occupiedId,
          ]);
          expect(got.status, `${kind}: ${JSON.stringify(got.gap)}`).toBe("answered");
          const again = await liveAsk(question);
          expect([again.status, asked.length - before], `${kind} never re-acquires`).toEqual([
            "answered",
            1,
          ]);
          acquired[kind] = { neededBox: needed, requested: asked.at(-1), answer: got };
        }
        record("live-acquired", acquired);
      } finally {
        await live.close();
      }

      const offline = await bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: false,
        reply: () => null,
      });
      try {
        const mcp = await offline.mcp();
        const viaPea = async (input: unknown) => {
          const res = await runHost(mcp, "operation.call", {
            body: { key: "space.query", request: input },
          });
          expect(res.isError, res.text).toBe(false);
          return (res.parsed.value ?? res.parsed.result ?? res.parsed) as Record<string, any>;
        };
        const published = await offline.http(
          "/actions",
          {
            id: randomUUID(),
            key: "page.publish",
            target: { kind: "host" },
            input: {
              kind: "page",
              slug: "every-kind-pod",
              title: "Every kind Pod",
              html: "<!doctype html><html><body>pod</body></html>",
            },
          },
          human,
        );
        expect([200, 202], published.text).toContain(published.status);
        const viaPod = async (input: unknown) => {
          const res = await offline.http(
            "/call",
            { key: "space.query", request: input },
            human,
            { document: DOC },
            { "x-pe-page": "every-kind-pod" },
          );
          expect(res.status, res.text).toBe(200);
          return res.json as Record<string, any>;
        };

        const doors: Record<string, unknown> = {};
        const snapshot = { ...occupiedSnapshot(occupiedId), observationId: occupiedId };
        for (const kind of KINDS) {
          const question = QUESTIONS[kind](0);
          const input = { observationId: occupiedId, documentKey: DOC, question };
          const [pea, pod, want] = [
            await viaPea(input),
            await viaPod(input),
            await direct(snapshot, question),
          ];
          expect(want.status, kind).toBe("answered");
          expect(withoutTimings(pod), kind).toEqual(withoutTimings(pea));
          expect(pea).toMatchObject({
            kind,
            status: "answered",
            liveSession: null,
            gap: null,
            provenance: {
              observationId: occupiedId,
              basis: { key: DOC, source: DOC, fence: FENCE, revision: 9 },
              ruleVersion: "space-replay/1",
            },
          });
          expect(pea.provenance.sources, kind).toHaveLength(3);
          expect(pea.answer.evidence, kind).toMatchObject({
            observationId: occupiedId,
            coverage: [],
            ...(kind === "route"
              ? {}
              : { summary: { complete: true, coverage: { totalGaps: 0 } } }),
          });
          expect(withoutTimings(pea.answer), kind).toEqual(withoutTimings(want[kind]));
          doors[kind] = { pea, pod };
        }
        const answers = doors as Record<string, { pea: Record<string, any> }>;
        expect(answers.census!.pea.answer.buckets.length).toBeGreaterThan(0);
        expect(answers.slice!.pea.answer.truncated).toBe(false);
        expect(answers.slice!.pea.answer.pieces).toBeLessThanOrEqual(50);
        expect(answers.probe!.pea.answer.ceiling).not.toBeNull();
        expect(answers.sweep!.pea.answer.verdict).toBe("full-blocked");
        expect(
          answers.sweep!.pea.answer.obstructions.map(
            (o: { subject: { subjectUniqueId: string } }) => o.subject.subjectUniqueId,
          ),
        ).toContain("beam-shared");
        expect(answers.route!.pea.answer.certified.length).toBeGreaterThan(0);
        expect(offline.wire.count(), "Pea and the Pod ask Revit nothing").toBe(0);
        record("closed-pea-and-pod", doors);

        const atPoint = (request: unknown, key = "space.query") =>
          offline.http("/call", { key, request }, human, undefined, {
            "x-pe-history-point": pointId,
          });
        const label = (intent: string) => ({
          intent,
          point: pointId,
          origin: "observed",
          alternative: null,
          laterEvidence: [],
        });
        const history: Record<string, unknown> = {};
        for (const kind of ["slice", "sweep"] as const) {
          const saved = await atPoint({ documentKey: DOC, question: QUESTIONS[kind](0) });
          expect(saved.status, saved.text).toBe(200);
          expect(saved.json, kind).toEqual({ ...recorded[kind], selection: label("saved") });
          history[`saved-${kind}`] = saved.json;
        }
        const never = QUESTIONS.slice(0, 9, 11);
        const neverWant = await direct(snapshot, never);
        const analysis = await atPoint({ documentKey: DOC, question: never });
        expect(analysis.status, analysis.text).toBe(200);
        expect(analysis.json).toMatchObject({
          kind: "slice",
          status: "answered",
          selection: label("analysis"),
          provenance: {
            observationId: occupiedId,
            observedAt: "2026-12-16T10:30:00.000Z",
            ruleVersion: "space-replay/1",
          },
        });
        expect(analysis.json.provenance.observationIds).toEqual([bandId, occupiedId].toSorted());
        const composedId = analysis.json.answer.evidence.observationId;
        expect(composedId).toMatch(/^[0-9a-f]{64}$/);
        expect(withoutTimings(analysis.json.answer)).toEqual(
          withoutTimings({
            ...neverWant.slice,
            evidence: { ...neverWant.slice.evidence, observationId: composedId },
          }),
        );
        history["analysis-slice"] = analysis.json;
        const beyond = await atPoint({ documentKey: DOC, question: QUESTIONS.slice(OUTSIDE(9)) });
        expect(beyond.status, beyond.text).toBe(200);
        expect(beyond.json).toMatchObject({
          status: "gap",
          answer: null,
          gap: { kind: "outside-reach" },
          selection: label("analysis"),
        });
        expect(beyond.json.gap.neededBox).toEqual({
          minX: OUTSIDE(9),
          minY: 0,
          minZ: 6.5,
          maxX: OUTSIDE(9) + 32,
          maxY: 20,
          maxZ: 8.5,
        });
        history["beyond-slice"] = beyond.json;
        const native = await atPoint({ elementIds: [1] }, "revit.detail.space-scene");
        expect([native.status, native.json?.error?.code]).toEqual([409, "history.read-only"]);
        expect(offline.wire.count(), "History answers ask Revit nothing").toBe(0);
        record("history-at-point", history);
      } finally {
        await offline.close();
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 120_000);

  test("first live ask on a never-captured opening acquires the engine's box once and reuses it", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-space-first-ask-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    try {
      const asked: Array<Record<string, number>> = [];
      const live = await bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: true,
        reply: (key, body) => {
          if (key !== "revit.detail.space-scene") return null;
          const bounds = (body as { bounds?: Record<string, number> }).bounds;
          if (!bounds) return null;
          expect(bounds.minX, "Scene.cs requires minX < maxX").toBeLessThan(bounds.maxX!);
          expect(bounds.minY, "Scene.cs requires minY < maxY").toBeLessThan(bounds.maxY!);
          expect(bounds.minZ, "Scene.cs requires minZ < maxZ").toBeLessThan(bounds.maxZ!);
          asked.push(bounds);
          const staged = stage(live.stateDir, {
            snapshot: snapshotOf({
              token: `first-${asked.length}`,
              revision: 9,
              observedAt: "2026-12-16T11:00:00Z",
              reach: bounds as unknown as Aabb,
              sources: [hostSource(9)],
              placed: [],
              chunks: [],
            }),
          });
          return { evidence: { documentKey: DOC, staging: staged.receipt } };
        },
      });
      try {
        const liveAsk = async (question: unknown) => {
          const res = await live.http(
            "/call",
            { key: "space.query", request: { documentKey: DOC, question } },
            human,
            { document: DOC },
          );
          expect(res.status, res.text).toBe(200);
          return res.json as Record<string, any>;
        };

        const question = QUESTIONS.route(0);
        const first = await liveAsk(question);
        expect(asked, "first live ask captures the engine's route corridor once").toEqual([
          { minX: 0, minY: 0, minZ: 0.5, maxX: 32, maxY: 20, maxZ: 11.5 },
        ]);
        expect(first.status, JSON.stringify(first.gap)).toBe("answered");
        expect(first.provenance?.observationId).toMatch(/^[0-9a-f]{64}$/);

        const wireAfterFirst = live.wire.count();
        const second = await liveAsk(question);
        expect([second.status, second.provenance?.observationId]).toEqual([
          "answered",
          first.provenance.observationId,
        ]);
        expect(live.wire.count() - wireAfterFirst, "second live ask makes zero Revit calls").toBe(
          0,
        );
      } finally {
        await live.close();
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test("first live probe ask on a never-captured opening captures a strictly ordered box once and answers", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-space-first-probe-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    try {
      const asked: Array<Record<string, number>> = [];
      const live = await bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: true,
        reply: (key, body) => {
          if (key !== "revit.detail.space-scene") return null;
          const bounds = (body as { bounds?: Record<string, number> }).bounds;
          if (!bounds) return null;
          expect(bounds.minX, "Scene.cs requires minX < maxX").toBeLessThan(bounds.maxX!);
          expect(bounds.minY, "Scene.cs requires minY < maxY").toBeLessThan(bounds.maxY!);
          expect(bounds.minZ, "Scene.cs requires minZ < maxZ").toBeLessThan(bounds.maxZ!);
          asked.push(bounds);
          const staged = stage(live.stateDir, {
            snapshot: snapshotOf({
              token: `first-probe-${asked.length}`,
              revision: 9,
              observedAt: "2026-12-16T11:00:00Z",
              reach: bounds as unknown as Aabb,
              sources: [hostSource(9)],
              placed: [],
              chunks: [],
            }),
          });
          return { evidence: { documentKey: DOC, staging: staged.receipt } };
        },
      });
      try {
        const liveAsk = async (question: unknown) => {
          const res = await live.http(
            "/call",
            { key: "space.query", request: { documentKey: DOC, question } },
            human,
            { document: DOC },
          );
          expect(res.status, res.text).toBe(200);
          return res.json as Record<string, any>;
        };

        const probe = QUESTIONS.probe(0);
        const first = await liveAsk(probe);
        expect(asked, "first live probe ask captures one strictly ordered column box").toEqual([
          { minX: 14.5, minY: 9.5, minZ: 0.5, maxX: 15.5, maxY: 10.5, maxZ: 7.5 },
        ]);
        expect(first.status, JSON.stringify(first.gap)).toBe("answered");
        expect(first.provenance?.observationId).toMatch(/^[0-9a-f]{64}$/);

        const wireAfterFirst = live.wire.count();
        const second = await liveAsk(probe);
        expect([second.status, second.provenance?.observationId]).toEqual([
          "answered",
          first.provenance.observationId,
        ]);
        expect(
          live.wire.count() - wireAfterFirst,
          "second live probe ask makes zero Revit calls",
        ).toBe(0);
      } finally {
        await live.close();
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test("every question the schema shows Pea runs as written on a never-captured opening", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const row = builtinLocalCatalog.find((op) => op.key === "space.query");
    const taught = JSON.parse(row?.requestSchemaJson ?? "{}").$defs?.SpaceReplayQuestionEncoded;
    expect(taught?.examples, "Pea reads these examples on the op:space.query row").toEqual(
      spaceQuestionExamples,
    );
    const stateRoot = join(tmpdir(), `pe-space-examples-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    try {
      let captures = 0;
      const live = await bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: true,
        reply: (key, body) => {
          if (key !== "revit.detail.space-scene") return null;
          const bounds = (body as { bounds?: Record<string, number> }).bounds;
          if (!bounds) return null;
          captures += 1;
          const level = (elementId: number, projectElevationFt: number) => ({
            point: [0, 0, projectElevationFt],
            normal: [0, 0, 1],
            members: [
              {
                source: 0,
                elementId,
                uniqueId: `level-${elementId}`,
                name: `Level ${elementId}`,
                projectElevationFt,
                buildingStory: true,
                scope: null,
              },
            ],
          });
          const staged = stage(live.stateDir, {
            snapshot: {
              ...snapshotOf({
                token: `example-${captures}`,
                revision: 9,
                observedAt: "2026-12-16T11:00:00Z",
                reach: bounds as unknown as Aabb,
                sources: [hostSource(9)],
                placed: [],
                chunks: [],
              }),
              levels: {
                sources: [
                  {
                    source: 0,
                    documentKey: DOC,
                    linkInstanceId: null,
                    name: "Host",
                    status: "loaded",
                    countedLevels: 2,
                    unavailableLevelIds: [],
                    reason: null,
                  },
                ],
                planes: [level(1, 0), level(2, 12)],
                work: { nativeMilliseconds: 0, startPrivateBytes: 0, endPrivateBytes: 0 },
              },
            },
          });
          return { evidence: { documentKey: DOC, staging: staged.receipt } };
        },
      });
      try {
        const seen: unknown[] = [];
        for (const question of spaceQuestionExamples) {
          const res = await live.http(
            "/call",
            { key: "space.query", request: { documentKey: DOC, question } },
            human,
            { document: DOC },
          );
          expect(res.status, `${question.kind}: ${res.text}`).toBe(200);
          const got = res.json as Record<string, any>;
          seen.push([question.kind, got.status, got.asOf, got.gap?.kind ?? null]);
        }
        expect(seen).toEqual(spaceQuestionExamples.map((q) => [q.kind, "answered", "now", null]));
      } finally {
        await live.close();
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 120_000);
});
