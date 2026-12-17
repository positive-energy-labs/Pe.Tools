/**
 * A live scene question's capture, through the one Space dispatch: a real desktop host over a
 * scripted Revit transport and the real built `Pe.Space.Runner`. The scripted Revit stages exactly
 * what C# `Scene.Write` stages: always a snapshot (its opening, each complete box it searched, the
 * focus it could not draw) and the chunks it read. Only the engine, asked again over retained
 * evidence, answers; a capture never answers its own question.
 *
 * Promoted from the second review of `lp/picture` (`r-pic2-*`):
 * 1. Reach: two disjoint focus searches are never one hull, and a reach past what was searched is a
 *    gap (dated) or one more capture (live), never a complete answer from the smaller capture.
 * 2. Representation: a meshes capture answers clearance and a host-derived pin.
 * 3. Opening and focus: a capture of another opening never answers this one, a focus the capture
 *    could not draw is missing focus, and another focus is never answered with this one's picture.
 * 4. Durability: a History-saved scene whose picture was evicted is drawn again from its
 *    observation (byte-identical), and is an honest gap when that observation is unreadable.
 * Kept from round 4: each representation answers once and asking again calls Revit nothing;
 * retained evidence of one element never answers another; a busy queue is `revit.busy`.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { readPeError } from "@pe/host-contracts/pe-api";
import { mintContext } from "../src/page-identity.ts";
import { bootSpaceHost, refusedReply } from "./space-host.ts";
import { type Aabb, encodeSolidBoxChunk, RUNNER_BINARY } from "./space-fixtures.ts";
import { DOC, FENCE, hostSource, sha, snapshotOf, stage } from "./space-snapshot-fixtures.ts";

type Representation = "overview" | "none" | "meshes";
type NativeRequest = {
  uniqueIds?: string[];
  bounds?: Aabb;
  contextPaddingFt?: number;
  contextRepresentation?: Representation;
};
type Answer = { status: number; json: any; text: string };
const human = mintContext({ kind: "human", via: "local" });

/** The document's elements as the scripted Revit holds them: a cube and two runs 50 ft apart. */
const WORLD: Record<string, { elementId: number; box: Aabb }> = {
  present: { elementId: 101, box: { minX: 0, minY: 0, minZ: 0, maxX: 2, maxY: 2, maxZ: 2 } },
  run0: { elementId: 102, box: { minX: 0, minY: 20, minZ: 0, maxX: 4, maxY: 21, maxZ: 1 } },
  run50: { elementId: 103, box: { minX: 50, minY: 20, minZ: 0, maxX: 54, maxY: 21, maxZ: 1 } },
};
const CHUNKS = Object.fromEntries(
  Object.entries(WORLD).map(([uniqueId, { elementId, box }]) => [
    uniqueId,
    encodeSolidBoxChunk({ docKey: DOC, elementId, uniqueId, category: "Ducts", box }),
  ]),
);
const REPRESENTATION = { overview: "overview", none: "none", meshes: "native-mesh" } as const;
const grow = (b: Aabb, d: number): Aabb => ({
  minX: b.minX - d,
  minY: b.minY - d,
  minZ: b.minZ - d,
  maxX: b.maxX + d,
  maxY: b.maxY + d,
  maxZ: b.maxZ + d,
});
const overlaps = (a: Aabb, b: Aabb) =>
  a.minX <= b.maxX &&
  b.minX <= a.maxX &&
  a.minY <= b.maxY &&
  b.minY <= a.maxY &&
  a.minZ <= b.maxZ &&
  b.minZ <= a.maxZ;

/**
 * What C# `Scene.Write` stages for one native request: each found focus searched in its own box
 * (grown by the padding; meshes raise it to 5 ft), the explicit bounds instead when given, nothing
 * for context none; every element of the document in a searched box; unknown focus unavailable.
 */
function nativeCapture(stateDir: string, request: NativeRequest) {
  const representation = request.contextRepresentation ?? "overview";
  const named = request.uniqueIds ?? [];
  const found = named.filter((id) => id in WORLD);
  const padding =
    representation === "meshes"
      ? Math.max(5, request.contextPaddingFt ?? 0)
      : (request.contextPaddingFt ?? 0);
  const searched = request.bounds
    ? [request.bounds]
    : representation === "none"
      ? []
      : found.map((id) => grow(WORLD[id]!.box, padding));
  const held = Object.keys(WORLD).filter(
    (id) => found.includes(id) || searched.some((box) => overlaps(box, WORLD[id]!.box)),
  );
  const snapshot = snapshotOf({
    token: "native",
    revision: 9,
    observedAt: "2026-12-17T11:00:00Z",
    reach: searched[0] ?? WORLD.present!.box,
    searched,
    representation: REPRESENTATION[representation],
    unavailableFocus: named
      .filter((id) => !(id in WORLD))
      .map((uniqueId) => ({
        elementId: 0,
        uniqueId,
        reason: "No element has this UniqueId in this document.",
      })),
    sources: [hostSource(9)],
    placed: [
      {
        sourceIndex: 0,
        elements: held.map((id) => ({
          elementId: WORLD[id]!.elementId,
          subjectUniqueId: id,
          chunkSha256: CHUNKS[id]!.ref.sha256,
          outcome: "acquired",
          reason: "none",
        })),
      },
    ],
    chunks: held.map((id) => CHUNKS[id]!.ref),
  });
  const staged = stage(stateDir, {
    snapshot,
    chunks: held.map((id) => CHUNKS[id]!.chunk.bytes),
  });
  return { evidence: { documentKey: DOC, staging: staged.receipt } };
}

const sceneQuestion = (
  focus: string[],
  contextRepresentation: Representation,
  contextPaddingFt = 4,
) => ({
  kind: "scene",
  scene: {
    focus: focus.map((subjectUniqueId) => ({
      documentKey: DOC,
      placement: { hostDocumentKey: DOC, linkUniqueId: null },
      subjectUniqueId,
    })),
    contextPaddingFt,
    contextRepresentation,
    maxTriangles: 50_000,
  },
});

/** A host whose scripted Revit captures as `Scene.Write` does (or refuses, while `busy`). */
async function withHost(
  run: (host: {
    ask: (
      question: unknown,
      extra?: { at?: string; request?: Record<string, unknown> },
    ) => Promise<Answer>;
    asked: NativeRequest[];
    live: Awaited<ReturnType<typeof bootSpaceHost>>;
    busy: { on: boolean };
  }) => Promise<void>,
  fence = FENCE,
) {
  const stateRoot = join(tmpdir(), `pe-space-capture-${randomUUID()}`);
  const asked: NativeRequest[] = [];
  const busy = { on: false };
  const live = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence,
    sessions: true,
    reply: (key, body) => {
      if (key !== "revit.detail.space-scene") return null;
      if (busy.on) return refusedReply("op.queue-unresponsive", "Revit's queue is not draining.");
      asked.push(body as NativeRequest);
      return nativeCapture(live.stateDir, body as NativeRequest);
    },
  });
  try {
    await run({
      ask: async (question, extra = {}) =>
        (await live.http(
          "/call",
          { key: "space.query", request: { documentKey: DOC, question, ...extra.request } },
          human,
          extra.at ? undefined : { document: DOC },
          extra.at ? { "x-pe-history-point": extra.at } : {},
        )) as Answer,
      asked,
      live,
      busy,
    });
  } finally {
    await live.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}

const answered = (res: Answer) => {
  expect(res.status, res.text).toBe(200);
  expect(res.json.status, JSON.stringify(res.json.gap)).toBe("answered");
  return res.json;
};
/** The PSC1 header a scene answer's artifact serves. */
async function headerOf(live: Awaited<ReturnType<typeof bootSpaceHost>>, url: string) {
  const got = await live.get(url, human);
  expect(got.status).toBe(200);
  const bytes = Buffer.from(got.bytes);
  return JSON.parse(bytes.subarray(8, 8 + bytes.readUInt32LE(4)).toString()) as Record<string, any>;
}
function findBlob(root: string, digest: string): string {
  for (const entry of readdirSync(root, { recursive: true }) as string[])
    if (entry.endsWith(digest)) return join(root, entry);
  throw new Error(`blob ${digest} not found under ${root}`);
}

describe("a live scene question's capture", () => {
  test.each(["overview", "none", "meshes"] as const)(
    "a %s capture is retained, answers through the engine, and asking again calls Revit nothing",
    async (representation) => {
      expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
      await withHost(async ({ ask, asked }) => {
        const question = sceneQuestion(["present"], representation);
        const first = answered(await ask(question));
        expect(asked, "one capture of exactly the named focus").toEqual([
          {
            uniqueIds: ["present"],
            contextPaddingFt: 4,
            contextRepresentation: representation,
            maxTriangles: 50_000,
          },
        ]);
        // Every answer names the retained observation it was drawn from.
        expect(first.provenance.observationId).toMatch(/^[0-9a-f]{64}$/);
        expect(first.answer.artifact.evidence.observationId).toBe(first.provenance.observationId);
        const again = answered(await ask(question));
        expect(again.answer.artifact.id).toBe(first.answer.artifact.id);
        expect(asked, "asking again makes zero Revit calls").toHaveLength(1);
      });
    },
    60_000,
  );

  test("reach: disjoint searches are never one hull, and a wider reach is never answered by a smaller capture", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    await withHost(async ({ ask, asked, live }) => {
      // Two runs 50 ft apart: two searched boxes; the corridor between them was never read.
      const runs = answered(await ask(sceneQuestion(["run0", "run50"], "meshes", 5)));
      const runsHeader = await headerOf(live, runs.answer.artifact.url);
      expect(runsHeader.evidence.searchedRegion ?? null, "two boxes are never claimed as one").toBe(
        null,
      );

      const near = answered(await ask(sceneQuestion(["present"], "meshes", 2)));
      expect(asked).toHaveLength(2);
      // Dated, the 5 ft capture names the gap: it never searched 100 ft (zero Revit calls).
      const wire = live.wire.count();
      const dated = (
        await ask(sceneQuestion(["present"], "meshes", 100), {
          request: { observationId: near.provenance.observationId },
        })
      ).json;
      expect([dated.status, dated.gap?.kind]).toEqual(["gap", "outside-reach"]);
      expect(live.wire.count()).toBe(wire);
      // Live, the wider reach is captured once and answered from that capture.
      const wide = answered(await ask(sceneQuestion(["present"], "meshes", 100)));
      expect(asked.at(-1)).toMatchObject({ uniqueIds: ["present"], contextPaddingFt: 100 });
      expect(asked).toHaveLength(3);
      expect(wide.provenance.observationId).not.toBe(near.provenance.observationId);
      const wideHeader = await headerOf(live, wide.answer.artifact.url);
      expect(wideHeader.evidence.searchedRegion.reach).toEqual(grow(WORLD.present!.box, 100));
    });
  }, 60_000);

  test("representation: a meshes capture answers clearance and a host-derived pin", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    await withHost(async ({ ask, live }) => {
      const scene = answered(await ask(sceneQuestion(["present"], "meshes", 2)));
      const { observationId, basis } = scene.provenance;
      const path = [
        [1, 1, 3],
        [1, 1, 6],
      ];
      const clearance = { widthFt: 1, heightFt: 1, clearanceFt: 0 };
      const verb = answered(
        await ask(
          { kind: "clearance", clearance: { polyline: path, ...clearance } },
          { request: { observationId } },
        ),
      );
      expect(verb.provenance.observationId).toBe(observationId);
      const pin = await live.http(
        "/pe/space/pins",
        {
          selection: { basis, observationId },
          scene: scene.answer.artifact.id,
          subject: "UniqueId:present",
          path,
          stationFt: 0.5,
          section: { kind: "plane", axis: "x", offset: 1, keep: "below" },
          camera: { kind: "orbit", pivot: [1, 1, 1], yaw: 1, elev: 0.6, zoom: 1 },
          measurement: { derive: "clearance", clearance },
          omissions: [],
        },
        human,
      );
      expect(pin.status, pin.text).toBe(200);
      expect(pin.json.measurement).toMatchObject({ by: "host", verdict: "full-clear" });
    });
  }, 60_000);

  test("opening: a capture of another opening never answers this one", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    // The host binds "reopened"; Revit's capture names the opening it actually read ("open-sp-1").
    await withHost(
      async ({ ask, asked }) => {
        const res = await ask(sceneQuestion(["present"], "none"));
        expect(res.status, res.text).toBe(200);
        expect(asked).toHaveLength(1);
        expect([res.json.status, res.json.gap?.kind, res.json.answer]).toEqual([
          "gap",
          "missing-observation",
          null,
        ]);
      },
      { ...FENCE, openId: "reopened" },
    );
  }, 60_000);

  test("focus: missing focus is never complete, and another focus never reuses this picture", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    await withHost(async ({ ask, asked }) => {
      answered(await ask(sceneQuestion(["present"], "overview")));
      // A focus the document lacks is captured once, then has nothing to draw: a gap, never the
      // present element's picture under its key.
      for (let i = 0; i < 2; i++) {
        const absent = (await ask(sceneQuestion(["absent"], "overview"))).json;
        expect([absent.status, absent.gap?.kind, absent.answer]).toEqual([
          "gap",
          "unsupported-question",
          null,
        ]);
      }
      expect(asked.map((r) => r.uniqueIds)).toEqual([["present"], ["absent"]]);

      const mixedQuestion = sceneQuestion(["present", "absent"], "none");
      const mixed = answered(await ask(mixedQuestion));
      expect(mixed.answer.artifact.scene.completeness).toMatchObject({
        complete: false,
        class: "limited",
      });
      expect(mixed.answer.omissions).toContainEqual(
        expect.objectContaining({ subjectUniqueId: "absent", reason: "failed-geometry" }),
      );
      const calls = asked.length;
      expect(answered(await ask(mixedQuestion)).answer.artifact.id).toBe(mixed.answer.artifact.id);
      expect(asked, "the repeat calls Revit nothing").toHaveLength(calls);
    });
  }, 60_000);

  test("durability: a saved scene's evicted picture is drawn again, or is an honest gap", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    await withHost(async ({ ask, asked, live }) => {
      const overview = sceneQuestion(["present"], "overview", 1);
      const focusOnly = sceneQuestion(["present"], "none", 1);
      const saved = answered(await ask(overview));
      const savedFocus = answered(await ask(focusOnly));
      const point = await live.http("/pe/history", { kind: "captured", document: DOC }, human);
      expect(point.status, point.text).toBe(200);
      const at = point.json.id as string;

      // One wide capture, then 34 distinct pictures drawn from it evict both saved pictures.
      answered(await ask(sceneQuestion(["present"], "overview", 40)));
      const captures = asked.length;
      for (let padding = 2; padding <= 35; padding++)
        answered(await ask(sceneQuestion(["present"], "overview", padding)));
      expect(asked, "every eviction picture is drawn offline").toHaveLength(captures);
      const url = saved.answer.artifact.url as string;
      expect((await live.get(url, human)).status, "the saved picture was evicted").toBe(404);

      const wire = live.wire.count();
      const again = (await ask(overview, { at })).json;
      expect([again.status, again.selection.intent, again.answer?.artifact.id]).toEqual([
        "answered",
        "saved",
        saved.answer.artifact.id,
      ]);
      const redrawn = await live.get(url, human, { "x-pe-history-point": at });
      expect(redrawn.status).toBe(200);
      expect(sha(redrawn.bytes)).toBe(saved.answer.artifact.id);
      expect(live.wire.count(), "drawn again with zero Revit calls").toBe(wire);

      // The observation behind the other saved picture can no longer be read: a gap, never a
      // saved answer whose digest nothing serves.
      const blob = findBlob(join(live.stateDir, "blobs"), CHUNKS.present!.ref.sha256);
      const bytes = readFileSync(blob);
      bytes[bytes.length - 1]! ^= 0xff;
      writeFileSync(blob, bytes);
      const lost = (await ask(focusOnly, { at })).json;
      expect([lost.status, lost.gap?.kind, lost.answer]).toEqual(["gap", "missing-picture", null]);
      expect(lost.provenance.observationId).toBe(savedFocus.provenance.observationId);
    });
  }, 120_000);

  test("retained evidence of one element never answers a scene focused on another", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    await withHost(async ({ ask, asked }) => {
      answered(await ask(sceneQuestion(["present"], "meshes")));
      const run = answered(await ask(sceneQuestion(["run50"], "meshes")));
      expect(
        asked.map((r) => r.uniqueIds),
        "the absent focus is captured",
      ).toEqual([["present"], ["run50"]]);
      expect(run.answer.artifact.scene.focusElements).toBe(1);
    });
  }, 60_000);

  test("a busy Revit queue reaches the caller as revit.busy, and the next ask answers", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    await withHost(async ({ ask, busy }) => {
      busy.on = true;
      const refused = await ask(sceneQuestion(["present"], "meshes"));
      expect([refused.status, refused.json?.error?.code], refused.text).toEqual([
        503,
        "revit.busy",
      ]);
      // Read exactly as the web's host client reads it: the problem's `refusal.code` is the field
      // the Picture's retry (`scene-source.ts`) compares with the shared code.
      const failure = await readPeError(
        new Response(refused.text, {
          status: refused.status,
          headers: { "content-type": "application/problem+json" },
        }),
      );
      const { REVIT_BUSY } = await import("@pe/host-contracts/operation-types");
      expect((failure.details as { refusal?: { code?: string } }).refusal?.code).toBe(REVIT_BUSY);
      busy.on = false;
      answered(await ask(sceneQuestion(["present"], "meshes")));
    });
  }, 60_000);
});
