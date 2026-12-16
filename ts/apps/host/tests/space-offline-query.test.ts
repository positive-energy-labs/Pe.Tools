/**
 * J4 · Close Revit (model-knowledge). Zero mocks: a real desktop host (real `pe.db`, real CAS, real
 * HTTP and MCP doors) over a scripted Revit transport, and the real built Linux `Pe.Space.Runner`.
 *
 * 1. Live: `revit.detail.space-scene` and `revit.detail.space-route` answers arrive with private
 *    staging receipts; Revit's staged files are the C# producer's exact bytes (PESG chunks, snapshot
 *    JSON, PSC1). The host verifies and publishes them before answering, then removes the folder.
 * 2. Revit closes and the host restarts over the same `pe.db` and CAS.
 * 3. A new question through HTTP `/call` and MCP `pe_read` answers from the dated observation with
 *    zero Revit exchanges, identical to direct `Pe.Space.Replay`; boundary, unloaded link, missing
 *    ID, other basis and a same-length corrupted chunk each return their named gap.
 * 4. A live Revit session in the roster changes nothing: still zero exchanges, still `liveSession: null`.
 * 5. `/pe/space/scenes/:id` serves verified bytes: 200, 400, 404 and 409 on same-length corruption.
 */
import { documentKeySchema } from "@pe/host-contracts/agent";
import { SpaceRunner } from "@pe/host-core";
import { Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { desktopSpaceRunnerLayer } from "../src/local/index.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { settle } from "./effect-test.ts";
import { bootSpaceHost, type WireLog } from "./space-host.ts";
import {
  IDENTITY,
  REFLECTED_LINK,
  ROTATED_LINK,
  RUNNER_BINARY,
  boxCorners,
  encodeSolidBoxChunk,
  type Aabb,
} from "./space-fixtures.ts";

const DOC = documentKeySchema.parse("doc-space-offline");
const LINK = "doc-space-offline-link";
const FENCE = { incarnationId: "inc-sp", openId: "open-sp-1", keyEpoch: 1 };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const hostSource = (revision: number) => ({
  placement: { hostDocumentKey: DOC },
  documentKey: DOC,
  revision: {
    kind: "observed",
    changeRevision: revision,
    version: "v1",
    opening: FENCE,
    basis: { key: DOC, source: DOC, fence: FENCE, revision },
  },
  toHost: IDENTITY,
  availability: "loaded",
  openWorksets: "",
});
const linkSource = (linkUniqueId: string, toHost: number[], loaded = true) => ({
  placement: { hostDocumentKey: DOC, linkUniqueId },
  documentKey: LINK,
  revision: loaded
    ? {
        kind: "observed",
        changeRevision: 5,
        version: "lv1",
        opening: FENCE,
        basis: { key: LINK, source: LINK, fence: FENCE, revision: 5 },
      }
    : { kind: "unavailable", reason: "source-unread" },
  toHost,
  availability: loaded ? "loaded" : "unloaded",
  openWorksets: "",
});

/** Snapshot JSON as Newtonsoft writes C# `SpaceObservationSnapshot` (null members omitted). */
function snapshotOf(opts: {
  token: string;
  revision: number;
  observedAt: string;
  reach: Aabb;
  sources: ReturnType<typeof hostSource | typeof linkSource>[];
  placed: Array<{ sourceIndex: number; elements: unknown[] }>;
  chunks: unknown[];
}) {
  return {
    schemaVersion: 1,
    observationId: opts.token,
    observedAt: opts.observedAt,
    ruleVersion: "space-replay/1",
    frame: "host-internal-ft",
    region: {
      hostDocumentKey: DOC,
      fence: FENCE,
      revision: opts.revision,
      reach: opts.reach,
      rules: {
        sources: ["Host", "RevitLink"],
        categories: [],
        kinds: ["Solid", "Mesh"],
        layers: [],
        exclusions: [],
        scope: opts.reach,
        reach: [boxCorners(opts.reach)],
        representation: "native-mesh",
        acquisitionRequested: true,
      },
      omissions: [],
      sources: opts.sources,
    },
    coverage: [],
    sources: opts.sources.map((s, i) => ({
      sourceIndex: i,
      kind: i === 0 ? "Host" : "RevitLink",
      placement: s.placement,
      documentKey: s.documentKey,
      elements: opts.placed.find((p) => p.sourceIndex === i)?.elements ?? [],
    })),
    chunks: opts.chunks,
  };
}

const beam = encodeSolidBoxChunk({
  docKey: LINK,
  elementId: 501,
  uniqueId: "beam-shared",
  category: "Structural Framing",
  box: { minX: 0, minY: 0, minZ: 5.5, maxX: 1, maxY: 20, maxZ: 12 },
});
const beamRef = {
  elementId: 501,
  subjectUniqueId: "beam-shared",
  chunkSha256: beam.ref.sha256,
  outcome: "acquired",
  reason: "none",
};
const OCCUPIED: Aabb = { minX: 0, minY: -5, minZ: 0, maxX: 40, maxY: 25, maxZ: 14 };
const EMPTY: Aabb = { minX: 100, minY: 0, minZ: 0, maxX: 140, maxY: 20, maxZ: 14 };
const scenePsc1 = (() => {
  const json = new TextEncoder().encode(JSON.stringify({ elements: [] }));
  const b = new Uint8Array(8 + json.byteLength + 12);
  b.set([0x50, 0x53, 0x43, 0x31]);
  new DataView(b.buffer).setInt32(4, json.byteLength, true);
  b.set(json, 8);
  return b;
})();

/** What the C# `SpaceStaging` writer does: files under `<state>/cache/space-staging/<token>/`. */
function stage(
  stateDir: string,
  files: { snapshot?: unknown; chunks?: Uint8Array[]; scene?: Uint8Array },
) {
  const token = randomUUID().replaceAll("-", "");
  const folder = join(stateDir, "cache", "space-staging", token);
  mkdirSync(join(folder, "chunks"), { recursive: true });
  const file = (path: string, bytes: Uint8Array) => {
    writeFileSync(join(folder, path), bytes);
    return { sha256: sha(bytes), byteLength: bytes.byteLength };
  };
  const snapshotBytes =
    files.snapshot === undefined
      ? null
      : new TextEncoder().encode(
          JSON.stringify({ ...(files.snapshot as object), observationId: token }),
        );
  return {
    token,
    folder,
    receipt: {
      token,
      ...(snapshotBytes ? { snapshot: file("snapshot.json", snapshotBytes) } : {}),
      chunks: (files.chunks ?? []).map((c) => file(join("chunks", `${sha(c)}.pesg`), c)),
      ...(files.scene ? { scene: file("scene.psc1", files.scene) } : {}),
    },
  };
}

const ROUTE = {
  corridor: [0, 0, 0.5, 32, 20, 11.5],
  from: { point: [2, 10, 6], direction: [1, 0, 0], leadFt: 1 },
  to: { point: [30, 10, 6], direction: [-1, 0, 0], leadFt: 1 },
  widthFt: 1,
  heightFt: 1,
  clearanceFt: 0.167,
  cellFt: 0.25,
  maxOptions: 1,
};
const withoutTimings = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(withoutTimings)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => !/(^ms$|Ms$)/.test(k))
            .map(([k, v]) => [k, withoutTimings(v)]),
        )
      : value;

const occupiedSnapshot = (token = "producer") =>
  snapshotOf({
    token,
    revision: 9,
    observedAt: "2026-12-16T10:30:00Z",
    reach: OCCUPIED,
    sources: [
      hostSource(9),
      linkSource("inst-rotated", ROTATED_LINK),
      linkSource("inst-reflected", REFLECTED_LINK),
    ],
    placed: [
      { sourceIndex: 1, elements: [beamRef] },
      { sourceIndex: 2, elements: [beamRef] },
    ],
    chunks: [beam.ref],
  });

/** Direct `Pe.Space.Replay` on the same snapshot and bytes, through the same runner binary. */
const direct = (snapshot: unknown, question: unknown) =>
  settle(
    Effect.gen(function* () {
      return yield* (yield* SpaceRunner).replay({
        request: { schemaVersion: 1, snapshot, question },
        chunks: [beam.chunk],
      });
    }).pipe(Effect.provide(desktopSpaceRunnerLayer({ command: { executable: RUNNER_BINARY } }))),
  ) as Promise<Record<string, any>>;

function findBlob(root: string, digest: string): string {
  for (const entry of readdirSync(root, { recursive: true }) as string[])
    if (entry.endsWith(digest)) return join(root, entry);
  throw new Error(`blob ${digest} not found under ${root}`);
}
const flipLastByte = (path: string) => {
  const bytes = readFileSync(path);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(path, bytes);
};

describe("J4 close Revit: dated Space answers with zero Revit calls", () => {
  test("capture live, restart closed, answer new questions over HTTP and MCP with named gaps", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-space-offline-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    try {
      /* ── 1. Live capture through the real staging handoff ─────────────────────────────── */
      let pendingReply: unknown = null;
      const live = await bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: true,
        reply: (key) => (key.startsWith("revit.detail.space-") ? pendingReply : null),
      });
      let occupiedId: string;
      let emptyId: string;
      let sceneOnlyId: string;
      try {
        const call = (key: string, request: unknown) =>
          live.http("/call", { key, request }, human, { document: DOC });

        const occupied = stage(live.stateDir, {
          snapshot: occupiedSnapshot(),
          chunks: [beam.chunk.bytes],
          scene: scenePsc1,
        });
        expect(existsSync(occupied.folder)).toBe(true);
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
        const sceneAnswer = await call("revit.detail.space-scene", { elementIds: [1] });
        expect(sceneAnswer.status, sceneAnswer.text).toBe(200);
        occupiedId = sceneAnswer.json.evidence.observationId;
        expect(occupiedId).toMatch(/^[0-9a-f]{64}$/);
        expect(sceneAnswer.json.evidence.staging).toBeUndefined();
        expect(existsSync(occupied.folder), "host removes the staging folder").toBe(false);

        // Empty inspected region, newer: no chunks, no picture, still a replayable observation.
        const empty = stage(live.stateDir, {
          snapshot: snapshotOf({
            token: "p",
            revision: 9,
            observedAt: "2026-12-16T10:31:00Z",
            reach: EMPTY,
            sources: [hostSource(9)],
            placed: [],
            chunks: [],
          }),
        });
        pendingReply = {
          evidence: { documentKey: DOC, staging: empty.receipt },
          certified: [],
          advisory: [],
        };
        const routeAnswer = await call("revit.detail.space-route", ROUTE);
        expect(routeAnswer.status, routeAnswer.text).toBe(200);
        emptyId = routeAnswer.json.evidence.observationId;
        expect(emptyId).not.toBe(occupiedId);

        // A link left unloaded: the capture is retained, but cannot certify.
        const unloaded = stage(live.stateDir, {
          snapshot: snapshotOf({
            token: "p",
            revision: 9,
            observedAt: "2026-12-16T10:29:00Z",
            reach: OCCUPIED,
            sources: [hostSource(9), linkSource("inst-rotated", ROTATED_LINK, false)],
            placed: [],
            chunks: [],
          }),
        });
        pendingReply = {
          evidence: { documentKey: DOC, staging: unloaded.receipt },
          certified: [],
          advisory: [],
        };
        sceneOnlyId = (await call("revit.detail.space-route", ROUTE)).json.evidence.observationId;

        // A tampered staged chunk (same length) refuses ingestion and still cleans its folder.
        const tampered = stage(live.stateDir, {
          snapshot: occupiedSnapshot(),
          chunks: [beam.chunk.bytes],
        });
        flipLastByte(join(tampered.folder, "chunks", `${beam.ref.sha256}.pesg`));
        pendingReply = {
          evidence: { documentKey: DOC, staging: tampered.receipt },
          certified: [],
          advisory: [],
        };
        const refusedIngest = await call("revit.detail.space-route", ROUTE);
        expect(refusedIngest.status).toBe(502);
        expect(refusedIngest.text).toContain("does not match its receipt digest");
        expect(existsSync(tampered.folder)).toBe(false);
      } finally {
        await live.close();
      }

      /* ── 2. Revit closed, host restarted over the same pe.db and CAS ───────────────────── */
      const offline = await bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: false,
        reply: () => null,
      });
      try {
        const wire: WireLog = offline.wire;
        expect(wire.count(), "a host with no Revit sessions sends nothing").toBe(0);
        const viaHttp = async (input: unknown) => {
          const res = await offline.http("/call", { key: "space.query", request: input }, human);
          expect(res.status, res.text).toBe(200);
          return res.json as Record<string, any>;
        };
        const mcp = await offline.mcp();
        const viaMcp = async (input: unknown) => {
          const res = await mcp.callTool("pe_read", { key: "op:space.query", input });
          expect(res.isError, res.text).toBe(false);
          return (res.parsed.value ?? res.parsed.result ?? res.parsed) as Record<string, any>;
        };

        /* ── 3. A new covered question, both doors, identical to direct replay ────────── */
        const route = { kind: "route", route: ROUTE };
        const want = await direct(
          { ...occupiedSnapshot(occupiedId), observationId: occupiedId },
          route,
        );
        expect(want.status).toBe("answered");
        expect(want.route.certified[0].verdict).toBe("CLEAR");
        for (const ask of [viaHttp, viaMcp]) {
          const got = await ask({ observationId: occupiedId, documentKey: DOC, question: route });
          expect(got.status).toBe("answered");
          expect(got.liveSession).toBeNull();
          expect(got.provenance).toMatchObject({
            observationId: occupiedId,
            observedAt: "2026-12-16T10:30:00.000Z",
            basis: { key: DOC, source: DOC, fence: FENCE, revision: 9 },
            ruleVersion: "space-replay/1",
          });
          expect(got.provenance.sources).toHaveLength(3);
          expect(withoutTimings(got.answer)).toEqual(withoutTimings(want.route));
        }
        // Containment inside the reflected placement's closed beam, and the straight check blocked by it.
        const inside = { kind: "containment", containment: { point: [15.5, 10, 8] } };
        const insideWant = await direct(
          { ...occupiedSnapshot(occupiedId), observationId: occupiedId },
          inside,
        );
        const insideGot = await viaHttp({ observationId: occupiedId, question: inside });
        expect(insideGot.status).toBe(insideWant.status);
        expect(withoutTimings(insideGot.answer ?? insideGot.gap)).toEqual(
          withoutTimings(insideWant.containment ?? insideWant.gap),
        );
        expect(insideGot.answer?.verdict ?? "UNKNOWN").not.toBe("OUTSIDE");

        // Latest dated capture of the document is the empty region: a route there is CLEAR.
        const emptyRoute = {
          ...ROUTE,
          corridor: [100, 0, 0.5, 132, 20, 11.5],
          from: { ...ROUTE.from, point: [102, 10, 6] },
          to: { ...ROUTE.to, point: [130, 10, 6] },
        };
        const latest = await viaMcp({
          documentKey: DOC,
          question: { kind: "route", route: emptyRoute },
        });
        expect(latest.provenance.observationId).toBe(emptyId);
        expect(latest.status).toBe("answered");
        expect(latest.answer.certified[0].verdict).toBe("CLEAR");

        /* ── 4. Named gaps, never CLEAR, never live ─────────────────────────────────────── */
        const crossing = await viaHttp({
          observationId: occupiedId,
          question: {
            kind: "route",
            route: {
              ...ROUTE,
              corridor: [0, 0, 0.5, 45, 20, 11.5],
              to: { ...ROUTE.to, point: [43, 10, 6] },
            },
          },
        });
        expect(crossing.status).toBe("gap");
        expect(crossing.gap.kind).toBe("outside-reach");
        expect(crossing.answer).toBeNull();
        const unloadedGap = await viaHttp({ observationId: sceneOnlyId, question: route });
        expect(unloadedGap.gap.kind).toBe("unloaded-source");
        const missingId = await viaMcp({
          observationId: "f".repeat(64),
          documentKey: DOC,
          question: route,
        });
        expect(missingId.gap.kind).toBe("missing-observation");
        expect(missingId.provenance).toBeNull();
        const otherRevision = await viaHttp({
          basis: { key: DOC, source: DOC, fence: FENCE, revision: 10 },
          question: route,
        });
        expect(otherRevision.gap.kind).toBe("missing-observation");
        const exactBasis = await viaHttp({
          basis: { key: DOC, source: DOC, fence: FENCE, revision: 9 },
          question: route,
        });
        expect(exactBasis.provenance.observationId).toBe(emptyId); // newest at that exact basis
        expect(exactBasis.gap?.kind).toBe("outside-reach"); // the empty region never saw this corridor

        // An exact ID with a basis: all four fields must be the observation's own, or nothing replays.
        const own = { key: DOC, source: DOC, fence: FENCE, revision: 9 };
        const conflicts: Array<[object, string, string[]]> = [
          [{ ...own, source: LINK }, "other-basis", ["source"]],
          [{ ...own, key: LINK }, "other-document", ["key"]],
          [{ ...own, fence: { ...FENCE, openId: "open-sp-2" } }, "other-basis", ["fence"]],
          [{ ...own, revision: 10 }, "other-basis", ["revision"]],
        ];
        for (const ask of [viaHttp, viaMcp]) {
          for (const [basis, kind, fields] of conflicts) {
            const got = await ask({ observationId: occupiedId, basis, question: route });
            expect([got.status, got.gap?.kind, got.gap?.fields, got.answer]).toEqual([
              "gap",
              kind,
              fields,
              null,
            ]);
            expect(got.provenance.basis).toEqual(own);
          }
          const matched = await ask({ observationId: occupiedId, basis: own, question: route });
          expect([matched.status, matched.provenance.observationId]).toEqual([
            "answered",
            occupiedId,
          ]);
          expect(withoutTimings(matched.answer)).toEqual(withoutTimings(want.route));
        }
        const crossed = await offline.http(
          "/call",
          {
            key: "space.query",
            request: { observationId: occupiedId, documentKey: LINK, basis: own, question: route },
          },
          human,
        );
        expect([crossed.status, crossed.text]).toEqual([400, expect.stringContaining("basis.key")]);

        flipLastByte(findBlob(join(offline.stateDir, "blobs"), beam.ref.sha256));
        const corrupt = await viaHttp({ observationId: occupiedId, question: route });
        expect(corrupt.status).toBe("gap");
        expect(corrupt.gap.kind).toBe("corrupt-chunk");
        expect(corrupt.gap.chunkSha256).toBe(beam.ref.sha256);
        expect(wire.count(), "offline answers send nothing to Revit").toBe(0);

        /* ── 5. Scene bytes from the verified store ─────────────────────────────────────── */
        const scene = await offline.get(`/pe/space/scenes/${sha(scenePsc1)}/artifact`, human);
        expect(scene.status).toBe(200);
        expect(sha(scene.bytes)).toBe(sha(scenePsc1));
        expect((await offline.get("/pe/space/scenes/not-a-digest/artifact", human)).status).toBe(
          400,
        );
        expect(
          (await offline.get(`/pe/space/scenes/${"a".repeat(64)}/artifact`, human)).status,
        ).toBe(404);
        const scenePath = findBlob(join(offline.stateDir, "blobs"), sha(scenePsc1));
        const before = statSync(scenePath).size;
        flipLastByte(scenePath);
        expect(statSync(scenePath).size).toBe(before);
        expect(
          (await offline.get(`/pe/space/scenes/${sha(scenePsc1)}/artifact`, human)).status,
        ).toBe(409);

        /* ── 6. A live session present changes nothing ──────────────────────────────────── */
        await offline.connectRevit();
        const settled = wire.count();
        const withLive = await viaMcp({
          documentKey: DOC,
          question: { kind: "route", route: emptyRoute },
        });
        const withLiveHttp = await viaHttp({
          documentKey: DOC,
          question: { kind: "route", route: emptyRoute },
        });
        for (const got of [withLive, withLiveHttp]) {
          expect(got.liveSession).toBeNull();
          expect(got.provenance.observationId).toBe(emptyId);
          expect(got.answer.certified[0].verdict).toBe("CLEAR");
        }
        expect(wire.count() - settled, "space.query never asks a connected Revit").toBe(0);
      } finally {
        await offline.close();
      }
    } finally {
      retireContext(human);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 120_000);
});
