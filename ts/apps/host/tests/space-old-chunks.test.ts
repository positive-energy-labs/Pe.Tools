import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { encodeSolidBoxChunk, type Aabb } from "./space-fixtures.ts";
import { bootSpaceHost } from "./space-host.ts";
import {
  DOC,
  FENCE,
  OCCUPIED,
  ROUTE,
  hostSource,
  snapshotOf,
  stage,
} from "./space-snapshot-fixtures.ts";

const SCENE_READ = "revit.detail.space-scene";
const BESIDE_ROUTE: Aabb = { minX: 5, minY: 1, minZ: 1, maxX: 7, maxY: 2, maxZ: 2 };
const ALSO_BESIDE: Aabb = { minX: 9, minY: 1, minZ: 1, maxX: 11, maxY: 2, maxZ: 2 };
const NEAR: Aabb = { minX: 4, minY: 0, minZ: 0, maxX: 8, maxY: 3, maxZ: 3 };
const WIDE: Aabb = { minX: 0, minY: -5, minZ: -5, maxX: 40, maxY: 25, maxZ: 14 };
const route = { kind: "route", route: ROUTE };
const subject = {
  documentKey: DOC,
  placement: { hostDocumentKey: DOC, linkUniqueId: null },
  subjectUniqueId: "duct-a",
};

interface Capture {
  readonly formatVersion: 1 | 2;
  readonly minute: number;
  readonly ducts: Readonly<Record<string, Aabb>>;
  readonly reach?: Aabb;
  readonly hostBoxes?: boolean;
  readonly focused?: boolean;
}

async function withModel(
  fresh: (read: number) => Capture,
  run: (model: Awaited<ReturnType<typeof open>>) => Promise<void>,
) {
  const stateRoot = join(tmpdir(), `pe-space-old-chunks-${randomUUID()}`);
  const model = await open(stateRoot, fresh);
  try {
    await run(model);
  } finally {
    await model.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}

async function open(stateRoot: string, fresh: (read: number) => Capture) {
  const human = mintContext({ kind: "human", via: "local" });
  let stored: Capture | null = null;
  let storedChunkShas: string[] = [];
  let reads = 0;
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (key) => (key === SCENE_READ ? captured(stored ?? fresh(++reads)) : null),
  });
  const captured = (c: Capture) => {
    const chunks = Object.entries(c.ducts).map(([uniqueId, box], i) => ({
      box,
      ...encodeSolidBoxChunk({
        docKey: DOC,
        elementId: 101 + i,
        uniqueId,
        category: "Ducts",
        box,
        formatVersion: c.formatVersion,
      }),
    }));
    storedChunkShas = chunks.map((x) => x.ref.sha256);
    const snapshot = snapshotOf({
      token: "capture",
      revision: 9,
      observedAt: `2026-12-17T10:${String(c.minute).padStart(2, "0")}:00Z`,
      reach: c.reach ?? OCCUPIED,
      sources: [hostSource(9)],
      placed: [
        {
          sourceIndex: 0,
          elements: chunks.map(({ ref, box }, i) => ({
            elementId: 101 + i,
            subjectUniqueId: ref.key.uniqueId,
            chunkSha256: ref.sha256,
            outcome: "acquired",
            reason: "none",
            category: "Ducts",
            ...(c.hostBoxes === false ? {} : { hostBox: box }),
          })),
        },
      ],
      chunks: chunks.map((x) => x.ref),
    });
    const staged = stage(host.stateDir, {
      snapshot: c.focused
        ? { ...snapshot, focusReadings: [{ subject, status: "present" }] }
        : snapshot,
      chunks: chunks.map((x) => x.chunk.bytes),
    });
    return {
      scene: { completeness: { complete: true, deferredCandidates: 0, limitReason: null } },
      evidence: { documentKey: DOC, staging: staged.receipt },
    };
  };
  const call = async (key: string, request: unknown, extra: Record<string, string> = {}) => {
    const point = "x-pe-history-point" in extra;
    const res = await host.http(
      "/call",
      { key, request },
      human,
      point ? undefined : { document: DOC },
      extra,
    );
    expect(res.status, res.text).toBe(200);
    return res.json;
  };
  return {
    reads: () => reads,
    damage: () => {
      const targetSha = storedChunkShas[0];
      expect(targetSha).toBeDefined();
      const blobsRoot = join(host.stateDir, "blobs");
      const entry = (readdirSync(blobsRoot, { recursive: true }) as string[]).find((name) =>
        name.endsWith(targetSha!),
      );
      expect(entry).toBeDefined();
      const fullPath = join(blobsRoot, entry!);
      const raw = readFileSync(fullPath);
      raw[raw.length - 1] ^= 0xff;
      writeFileSync(fullPath, raw);
    },
    store: async (capture: Capture): Promise<string> => {
      stored = capture;
      const body = await call(SCENE_READ, { uniqueIds: ["duct-a"] });
      stored = null;
      return body.evidence.observationId;
    },
    ask: (question: unknown, extra: object = {}, at?: string) =>
      call(
        "space.query",
        { documentKey: DOC, question, ...extra },
        at ? { "x-pe-history-point": at } : {},
      ),
    point: async (): Promise<string> => {
      const res = await host.http("/pe/history", { kind: "captured", document: DOC }, human);
      expect(res.status, res.text).toBe(200);
      return res.json.id;
    },
    close: async () => {
      await host.close();
      retireContext(human);
    },
  };
}

const old = (minute: number, ducts: Capture["ducts"]): Capture => ({
  formatVersion: 1,
  minute,
  ducts,
});

describe("stored geometry in the first chunk format", () => {
  test.each<[string, Capture[]]>([
    ["one capture", [old(1, { "duct-a": BESIDE_ROUTE })]],
    ["two captures", [old(1, { "duct-a": BESIDE_ROUTE }), old(2, { "duct-b": ALSO_BESIDE })]],
  ])(
    "%s: a live question reads the model once and answers from the new capture",
    (_, captures) =>
      withModel(
        () => ({
          formatVersion: 2,
          minute: 30,
          ducts: { "duct-a": BESIDE_ROUTE, "duct-b": ALSO_BESIDE },
        }),
        async (model) => {
          const stored: string[] = [];
          for (const capture of captures) stored.push(await model.store(capture));

          const first = await model.ask(route);
          expect(first.status, JSON.stringify(first.gap)).toBe("answered");
          expect(first.answer.certified[0].verdict).toBe("CLEAR");
          expect(first.provenance.observationIds).toHaveLength(1);
          expect(stored).not.toContain(first.provenance.observationId);
          expect(model.reads()).toBe(1);

          const again = await model.ask(route);
          expect(again.provenance.observationId).toBe(first.provenance.observationId);
          expect(model.reads()).toBe(1);
        },
      ),
    60_000,
  );

  test(
    "a picture that reaches a second old capture only after the first repair is repaired again",
    () =>
      withModel(
        (read): Capture =>
          read === 1
            ? {
                formatVersion: 2,
                minute: 30,
                ducts: { "duct-a": BESIDE_ROUTE },
                reach: NEAR,
                focused: true,
              }
            : {
                formatVersion: 2,
                minute: 31,
                ducts: { "duct-a": BESIDE_ROUTE, "duct-b": ALSO_BESIDE },
                reach: WIDE,
                focused: true,
              },
        async (model) => {
          const nearOld = await model.store({
            ...old(1, { "duct-a": BESIDE_ROUTE }),
            reach: NEAR,
            hostBoxes: false,
            focused: true,
          });
          await model.store(old(2, { "duct-b": ALSO_BESIDE }));
          const scene = {
            kind: "scene",
            scene: { focus: [subject], contextPaddingFt: 5, contextRepresentation: "meshes" },
          };
          const alone = await model.ask(scene, { observationId: nearOld });
          expect(alone.gap.kind).toBe("corrupt-chunk");
          expect(model.reads()).toBe(0);

          const drawn = await model.ask(scene);
          expect(drawn.status, JSON.stringify(drawn.gap)).toBe("answered");
          expect(model.reads()).toBe(2);
        },
      ),
    60_000,
  );

  test(
    "geometry damaged on disk is read again and stored whole",
    () =>
      withModel(
        () => ({ formatVersion: 2, minute: 30, ducts: { "duct-a": BESIDE_ROUTE } }),
        async (model) => {
          await model.store({ formatVersion: 2, minute: 1, ducts: { "duct-a": BESIDE_ROUTE } });
          model.damage();
          const answer = await model.ask(route);
          expect(answer.status, JSON.stringify(answer.gap)).toBe("answered");
          expect(answer.answer.certified[0].verdict).toBe("CLEAR");
          expect(model.reads()).toBe(1);
        },
      ),
    60_000,
  );

  test(
    "a fresh read that is refused too ends in its own gap after one read",
    () =>
      withModel(
        (read) => old(30 + read, { "duct-a": BESIDE_ROUTE }),
        async (model) => {
          const stored = await model.store(old(1, { "duct-a": ALSO_BESIDE }));
          const refused = await model.ask(route);
          expect(refused.gap.kind).toBe("corrupt-chunk");
          expect(refused.gap.reason).toContain("version 1");
          expect(refused.provenance.observationIds).not.toContain(stored);
          expect(model.reads()).toBe(1);
        },
      ),
    60_000,
  );

  test(
    "a named capture and a History point give the reason and read nothing",
    () =>
      withModel(
        () => ({ formatVersion: 2, minute: 30, ducts: { "duct-a": BESIDE_ROUTE } }),
        async (model) => {
          const stored = await model.store(old(1, { "duct-a": BESIDE_ROUTE }));
          const point = await model.point();
          for (const answer of [
            await model.ask(route, { observationId: stored }),
            await model.ask(route, {}, point),
            await model.ask(route, { intent: "analysis" }, point),
          ]) {
            expect(answer.gap?.kind, JSON.stringify(answer)).toBe("corrupt-chunk");
            expect(answer.gap.reason).toContain("version 1");
            expect(answer.provenance.observationId).toBe(stored);
          }
          expect(model.reads()).toBe(0);
        },
      ),
    60_000,
  );
});
