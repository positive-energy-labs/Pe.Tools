/**
 * J4 · Close Revit (model-knowledge). Zero mocks: a real desktop host (real `pe.db`, real CAS, real
 * HTTP and MCP doors) over a scripted Revit transport, and the real built Linux `Pe.Space.Runner`.
 *
 * 1. Live: `revit.detail.space-scene` answers arrive with private staging receipts; Revit's staged
 *    files are the C# producer's exact bytes (PESG chunks, snapshot JSON, PSC1). The host verifies
 *    and publishes them before answering, then removes the folder. A live `space.query` (document
 *    only) asks the engine first and acquires through `revit.detail.space-scene` only the extent
 *    the engine proves missing, once; a pin's full verdict is the host's own clearance replay.
 * 2. Revit closes and the host restarts over the same `pe.db` and CAS.
 * 3. A new question through HTTP `/call`, Pea's MCP `pe_read` and a Pod's Page door answers from the
 *    dated observation with zero Revit exchanges, identical to direct `Pe.Space.Replay` and to each
 *    other (answer, provenance and gaps); boundary, unloaded link, missing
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
import { reveal } from "@pe/host-contracts/credential-read";
import {
  mintContext,
  mintPageLoad,
  PAGE_LOAD_HEADER,
  retireContext,
} from "../src/page-identity.ts";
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
  // The header binds the picture to its opening and draws the pinned beam as focus.
  const json = new TextEncoder().encode(
    JSON.stringify({
      evidence: { documentKey: DOC, revision: 9 },
      elements: [
        {
          focus: true,
          handle: { uniqueId: "beam-shared", linkInstanceUniqueId: "inst-reflected" },
        },
      ],
    }),
  );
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
const EMPTY_ROUTE = {
  ...ROUTE,
  corridor: [100, 0, 0.5, 132, 20, 11.5],
  from: { ...ROUTE.from, point: [102, 10, 6] },
  to: { ...ROUTE.to, point: [130, 10, 6] },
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
      let savedPin: { id: string };
      let occupiedId: string;
      let emptyId: string;
      let sceneOnlyId: string;
      let pointId: string;
      let recordedRoute: Record<string, unknown>;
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

        // A question asked live before the point: the capture covers it, so no wire call, and the
        // answer is kept as the document's saved answer, which the point seals.
        const wireBeforeAsk = live.wire.keys().length;
        const asked = await call("space.query", {
          documentKey: DOC,
          question: { kind: "route", route: ROUTE },
        });
        expect(asked.status, asked.text).toBe(200);
        expect([asked.json.status, asked.json.provenance.observationId]).toEqual([
          "answered",
          occupiedId,
        ]);
        expect(live.wire.keys().length).toBe(wireBeforeAsk);
        recordedRoute = asked.json;
        // r-host-keep-key-coarse: a dated ask of the same question names its evidence, not "now";
        // it is answered (a fresh replay, its own timings) but never replaces the live saved answer.
        const dated = await call("space.query", {
          documentKey: DOC,
          observationId: occupiedId,
          question: { kind: "route", route: ROUTE },
        });
        expect(dated.json.status).toBe("answered");
        expect(dated.json).not.toEqual(recordedRoute);

        // A History point taken now holds exactly the occupied capture as its Space evidence.
        const point = await live.http("/pe/history", { kind: "captured", document: DOC }, human);
        expect(point.status, point.text).toBe(200);
        pointId = point.json.id;

        const pin = {
          selection: {
            basis: { key: DOC, source: DOC, fence: FENCE, revision: 9 },
            observationId: occupiedId,
          },
          scene: sha(scenePsc1),
          subject: "UniqueId:beam-shared@doc-space-offline/inst-reflected",
          path: [
            [2, 10, 6],
            [30, 10, 6],
          ],
          stationFt: 13.5,
          section: { kind: "plane", axis: "x", offset: 15.5, keep: "below" },
          camera: { kind: "orbit", pivot: [15.5, 10, 6], yaw: 1, elev: 0.6, zoom: 1 },
          measurement: { valueFt: 0.25, method: "probe", verdict: "sampled-gap" },
          omissions: [],
        };
        const otherPlacement = await live.http(
          "/pe/space/pins",
          { ...pin, subject: "UniqueId:beam-shared@doc-space-offline/other-link" },
          human,
        );
        expect(otherPlacement.status).toBe(409);
        const pinned = await live.http("/pe/space/pins", pin, human);
        expect(pinned.status, pinned.text).toBe(200);
        savedPin = pinned.json;
        expect(savedPin).toMatchObject({
          ...pin,
          measurement: { ...pin.measurement, by: "caller" },
        });
        // A caller cannot assert a full verdict; the host derives one by replaying the pin's own path.
        const asserted = await live.http(
          "/pe/space/pins",
          { ...pin, measurement: { valueFt: 1, method: "eye", verdict: "full-clear" } },
          human,
        );
        expect(asserted.status).toBe(400);
        const derive = {
          derive: "clearance",
          clearance: { widthFt: 1, heightFt: 1, clearanceFt: 0.1 },
        };
        // r-host-derive-filter-launders: the caller names the profile only. Every way a caller could
        // narrow what the engine sees (exclude the pin's own subject, a category or layer that
        // matches nothing, one source) or smuggle a key is refused before anything replays.
        for (const clearance of [
          {
            ...derive.clearance,
            filter: {
              exclusions: [
                {
                  documentKey: LINK,
                  placement: { hostDocumentKey: DOC, linkUniqueId: "inst-reflected" },
                  subjectUniqueId: "beam-shared",
                },
              ],
            },
          },
          { ...derive.clearance, filter: { categories: ["No Such Category"] } },
          { ...derive.clearance, filter: { sources: ["Host"] } },
          { ...derive.clearance, filter: { layers: ["zz-none*"] } },
          { ...derive.clearance, by: "host", verdict: "full-clear" },
          {
            ...derive.clearance,
            observationId: "x",
            region: { kind: "box", box: [0, 0, 0, 1, 1, 1] },
          },
          { ...derive.clearance, widthFt: 0 },
        ]) {
          const laundered = await live.http(
            "/pe/space/pins",
            { ...pin, measurement: { derive: "clearance", clearance } },
            human,
          );
          expect([laundered.status, laundered.json?.measurement?.verdict]).toEqual([
            400,
            undefined,
          ]);
        }
        const blocked = await live.http("/pe/space/pins", { ...pin, measurement: derive }, human);
        expect(blocked.status, blocked.text).toBe(200);
        expect(blocked.json.measurement).toMatchObject({
          by: "host",
          verdict: "full-blocked",
          method: "engine-sweep",
          clearance: derive.clearance,
        });
        expect(blocked.json.measurement.obstructions[0].handle).toMatchObject({
          uniqueId: "beam-shared",
          linkInstanceUniqueId: "inst-reflected",
        });
        expect(blocked.json.measurement.valueFt).toBeLessThanOrEqual(0);
        const clearPath = {
          path: [
            [2, 10, 6],
            [10, 10, 6],
          ],
          stationFt: 1,
        };
        const clear = await live.http(
          "/pe/space/pins",
          { ...pin, ...clearPath, measurement: derive },
          human,
        );
        expect(clear.status, clear.text).toBe(200);
        expect(clear.json.measurement).toMatchObject({
          by: "host",
          verdict: "full-clear",
          valueFt: null,
          obstructions: [],
        });
        expect(
          (
            await live.http("/pe/space/pins", pin, human, undefined, {
              "x-pe-history-point": pointId,
            })
          ).status,
        ).toBe(409);
        expect(
          (await live.http("/pe/space/pins", { ...pin, scene: "a".repeat(64) }, human)).status,
        ).toBe(409);
        expect((await live.http("/pe/space/pins", { ...pin, stationFt: 29 }, human)).status).toBe(
          400,
        );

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
        pendingReply = { evidence: { documentKey: DOC, staging: empty.receipt } };
        // A live ask (document only): the engine proves the retained capture misses this corridor,
        // so the host acquires its declared extent once, then answers from the new capture.
        const before = live.wire.keys().length;
        const liveAsk = { documentKey: DOC, question: { kind: "route", route: EMPTY_ROUTE } };
        const acquired = await call("space.query", liveAsk);
        expect(acquired.status, acquired.text).toBe(200);
        expect(live.wire.keys().slice(before)).toEqual(["revit.detail.space-scene"]);
        expect(acquired.json).toMatchObject({
          kind: "route",
          status: "answered",
          liveSession: null,
        });
        expect(acquired.json.answer.certified[0].verdict).toBe("CLEAR");
        emptyId = acquired.json.provenance.observationId;
        expect(emptyId).not.toBe(occupiedId);
        expect(existsSync(empty.folder)).toBe(false);
        // Covered now: the same live ask never re-acquires.
        const again = await call("space.query", liveAsk);
        expect([again.json.status, again.json.provenance.observationId]).toEqual([
          "answered",
          emptyId,
        ]);
        expect(live.wire.keys().length - before).toBe(1);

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
        pendingReply = { evidence: { documentKey: DOC, staging: unloaded.receipt } };
        sceneOnlyId = (await call("revit.detail.space-scene", { elementIds: [1] })).json.evidence
          .observationId;

        // A tampered staged chunk (same length) refuses ingestion and still cleans its folder.
        const tampered = stage(live.stateDir, {
          snapshot: occupiedSnapshot(),
          chunks: [beam.chunk.bytes],
        });
        flipLastByte(join(tampered.folder, "chunks", `${beam.ref.sha256}.pesg`));
        pendingReply = { evidence: { documentKey: DOC, staging: tampered.receipt } };
        const refusedIngest = await call("revit.detail.space-scene", { elementIds: [1] });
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
        const reopened = await offline.get(`/pe/space/pins/${savedPin.id}`, human);
        expect(JSON.parse(new TextDecoder().decode(reopened.bytes))).toEqual({
          pin: savedPin,
          gaps: [],
        });
        const viaHttp = async (input: unknown) => {
          const res = await offline.http("/call", { key: "space.query", request: input }, human);
          expect(res.status, res.text).toBe(200);
          return res.json as Record<string, any>;
        };
        for (const kind of ["census", "slice", "probe", "sweep", "scene"]) {
          const result = await viaHttp({
            observationId: occupiedId,
            question: { kind, [kind]: {} },
          });
          expect(result).toMatchObject({
            status: "gap",
            gap: { kind: "unsupported-question" },
            answer: null,
          });
        }
        // Valid scene projection (with omitted maxTriangles defaulting to 1.5M) answers offline,
        // stages PSC1 privately, and publishes verified bytes to the host cache with zero Revit calls.
        const projected = await viaHttp({
          observationId: occupiedId,
          question: {
            kind: "scene",
            scene: {
              focus: [
                {
                  documentKey: LINK,
                  placement: { hostDocumentKey: DOC, linkUniqueId: "inst-reflected" },
                  subjectUniqueId: "beam-shared",
                },
              ],
              contextPaddingFt: 5,
              contextRepresentation: "meshes",
            },
          },
        });
        expect(projected.status).toBe("answered");
        expect(projected.answer.artifact.id).toMatch(/^[0-9a-f]{64}$/);
        expect(projected.answer.artifact.evidence.staging).toBeUndefined();
        expect(projected.answer.artifact.evidence.observationId).toBe(occupiedId);
        expect(projected.answer.omissions).toEqual([]);
        const fetchedProjected = await offline.get(
          `/pe/space/scenes/${projected.answer.artifact.id}/artifact`,
          human,
        );
        expect(fetchedProjected.status).toBe(200);
        expect(Buffer.from(fetchedProjected.bytes.subarray(0, 4)).toString("ascii")).toBe("PSC1");
        const mcp = await offline.mcp();
        const viaMcp = async (input: unknown) => {
          const res = await mcp.callTool("pe_read", { key: "op:space.query", input });
          expect(res.isError, res.text).toBe(false);
          return (res.parsed.value ?? res.parsed.result ?? res.parsed) as Record<string, any>;
        };

        // A Pod: a published Page bound to the document, calling through its own Page door as
        // `pe.read("space.query", ...)` does. Revit is closed, so no opening is there to resolve.
        const published = await offline.http(
          "/actions",
          {
            id: randomUUID(),
            key: "page.publish",
            target: { kind: "host" },
            input: {
              kind: "page",
              slug: "space-pod",
              title: "Space Pod",
              html: "<!doctype html><html><body>pod</body></html>",
            },
          },
          human,
        );
        expect([200, 202], published.text).toContain(published.status);
        const podLoad = mintPageLoad("page:@pages/space-pod", DOC, Date.now(), null, false);
        const podCall = async (
          key: string,
          request: unknown,
          extra: Record<string, string> = {},
        ) => {
          const res = await fetch(
            `${offline.baseUrl}/pages/space-pod/call?target=${encodeURIComponent(DOC)}`,
            {
              method: "POST",
              headers: {
                origin: "null",
                "content-type": "application/json",
                [PAGE_LOAD_HEADER]: reveal(podLoad),
                ...extra,
              },
              body: JSON.stringify({ key, request }),
            },
          );
          const text = await res.text();
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {}
          return { status: res.status, text, json };
        };
        const viaPod = async (input: unknown) => {
          const res = await podCall("space.query", input);
          expect(res.status, res.text).toBe(200);
          return res.json as Record<string, any>;
        };

        /* ── 3. A new covered question, every door, identical to direct replay ────────── */
        const route = { kind: "route", route: ROUTE };
        const want = await direct(
          { ...occupiedSnapshot(occupiedId), observationId: occupiedId },
          route,
        );
        expect(want.status).toBe("answered");
        expect(want.route.certified[0].verdict).toBe("CLEAR");
        // Pea and the Pod get the same bounded answer and the same named gaps, Revit closed.
        for (const input of [
          { observationId: occupiedId, documentKey: DOC, question: route },
          { observationId: sceneOnlyId, documentKey: DOC, question: route },
          { observationId: occupiedId, documentKey: DOC, question: { kind: "scene", scene: {} } },
        ]) {
          const [pea, pod] = [await viaMcp(input), await viaPod(input)];
          expect(withoutTimings(pod)).toEqual(withoutTimings(pea));
          expect(pea.provenance?.sources ?? pea.gap).toBeTruthy();
        }
        expect(wire.count(), "Pea and the Pod ask Revit nothing").toBe(0);
        for (const ask of [viaHttp, viaMcp, viaPod]) {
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

        // The empty region's own capture answers a route there CLEAR.
        const emptyRoute = EMPTY_ROUTE;
        const emptyAnswer = await viaMcp({
          observationId: emptyId,
          documentKey: DOC,
          question: { kind: "route", route: emptyRoute },
        });
        expect(emptyAnswer.provenance.observationId).toBe(emptyId);
        expect(emptyAnswer.status).toBe("answered");
        expect(emptyAnswer.answer.certified[0].verdict).toBe("CLEAR");
        expect(emptyAnswer.selection).toEqual({ intent: "live", point: null, laterEvidence: [] });
        // A document alone selects nothing: no newest-capture guess.
        const unselected = await offline.http(
          "/call",
          { key: "space.query", request: { documentKey: DOC, question: route } },
          human,
        );
        expect([unselected.status, unselected.json?.error?.code]).toEqual([400, "read.invalid"]);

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
        expect(crossing.gap.neededBox).toEqual({
          minX: 0,
          minY: 0,
          minZ: 0.5,
          maxX: 45,
          maxY: 20,
          maxZ: 11.5,
        });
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

        /* ── 4b. Under a History point: one selection rule, refused before any replay ──── */
        const atPoint = (key: string, request: unknown) =>
          offline.http("/call", { key, request }, human, undefined, {
            "x-pe-history-point": pointId,
          });
        const pointLabel = (intent: string, laterEvidence: string[] = []) => ({
          intent,
          point: pointId,
          laterEvidence,
        });
        // (a) A question the document asked before the point returns its original answer exactly:
        // equal timings prove nothing was replayed. Naming the capture it came from changes nothing.
        const saved = await atPoint("space.query", { documentKey: DOC, question: route });
        expect(saved.status, saved.text).toBe(200);
        expect(saved.json).toEqual({ ...recordedRoute, selection: pointLabel("saved") });
        const savedByCapture = await atPoint("space.query", {
          documentKey: DOC,
          observationId: occupiedId,
          question: route,
        });
        expect(savedByCapture.json).toEqual(saved.json);
        // (b) A question never recorded is a new answer over the point's own evidence, labelled
        // analysis, naming the observation, its date and the rules it ran.
        const never = {
          kind: "clearance",
          clearance: {
            polyline: [
              [2, 10, 6],
              [30, 10, 6],
            ],
            widthFt: 1,
            heightFt: 1,
            clearanceFt: 0.1,
          },
        };
        const neverWant = await direct(
          { ...occupiedSnapshot(occupiedId), observationId: occupiedId },
          never,
        );
        expect(neverWant.status).toBe("answered");
        const analysis = await atPoint("space.query", { documentKey: DOC, question: never });
        expect(analysis.status, analysis.text).toBe(200);
        expect(analysis.json).toMatchObject({
          kind: "clearance",
          status: "answered",
          selection: pointLabel("analysis"),
          provenance: {
            observationId: occupiedId,
            observedAt: "2026-12-16T10:30:00.000Z",
            ruleVersion: "space-replay/1",
          },
        });
        expect(withoutTimings(analysis.json.answer)).toEqual(withoutTimings(neverWant.clearance));
        // Asking strictly for a saved answer that was never recorded refuses; it never replays.
        const notSaved = await atPoint("space.query", {
          documentKey: DOC,
          intent: "saved",
          question: never,
        });
        expect([notSaved.status, notSaved.json?.error?.code]).toEqual([409, "history.unavailable"]);
        // Without the document named there is no saved answer to match: the route replays.
        const replayed = await atPoint("space.query", {
          observationId: occupiedId,
          question: route,
        });
        expect(replayed.json.selection).toEqual(pointLabel("analysis"));
        expect(withoutTimings(replayed.json.answer)).toEqual(withoutTimings(want.route));
        // (c) Crossing the retained boundary is a named gap. The empty corridor was asked live only
        // after the point: the point's own capture never reached it, and nothing is acquired.
        const beyond = { kind: "route", route: EMPTY_ROUTE };
        const unreached = await atPoint("space.query", { documentKey: DOC, question: beyond });
        expect([unreached.status, unreached.json.status, unreached.json.gap?.kind]).toEqual([
          200,
          "gap",
          "outside-reach",
        ]);
        expect(unreached.json.selection).toEqual(pointLabel("analysis"));
        // Only an explicit analysis may cross to later evidence, and it says it did.
        const later = await atPoint("space.query", {
          documentKey: DOC,
          observationId: emptyId,
          intent: "analysis",
          question: beyond,
        });
        expect([later.json.status, later.json.selection]).toEqual([
          "answered",
          pointLabel("analysis", [emptyId]),
        ]);
        // r-host-page-door-point: the point a Pod views travels on to /call, never stripped. History
        // is local (a local person or Pea), so a Page at a point is refused there, never answered live.
        const podAtPoint = await podCall(
          "space.query",
          { documentKey: DOC, question: route },
          { "x-pe-history-point": pointId },
        );
        expect([podAtPoint.status, podAtPoint.json?.error?.code]).toEqual([
          403,
          "history.local-only",
        ]);
        // Failure Exercise #1: a valid, verified observation ID that the point never held.
        const outside = await atPoint("space.query", {
          observationId: emptyId,
          question: { kind: "route", route: emptyRoute },
        });
        expect([outside.status, outside.json.status, outside.json.gap?.kind]).toEqual([
          200,
          "gap",
          "outside-point",
        ]);
        expect(outside.json.answer).toBeNull();
        // Compare `now` (the web's `?at=P&compare=now`): this side reads live while the point
        // stays held, so the same ask the point refuses answers from the live store, labelled live.
        const compared = await offline.http(
          "/call",
          {
            key: "space.query",
            request: { observationId: emptyId, question: { kind: "route", route: emptyRoute } },
          },
          human,
          undefined,
          { "x-pe-history-point": pointId, "x-pe-history-compare": "now" },
        );
        expect([compared.status, compared.json.status, compared.json.selection]).toEqual([
          200,
          "answered",
          { intent: "live", point: null, laterEvidence: [] },
        ]);
        // ... with the wrong basis, and against the wrong model entirely.
        const otherBasis = await atPoint("space.query", {
          observationId: occupiedId,
          basis: { ...own, revision: 10 },
          question: route,
        });
        expect([otherBasis.json.gap?.kind, otherBasis.json.gap?.fields]).toEqual([
          "other-basis",
          ["revision"],
        ]);
        const otherModel = await atPoint("space.query", {
          observationId: occupiedId,
          documentKey: LINK,
          question: route,
        });
        expect([otherModel.status, otherModel.json?.error?.code]).toEqual([
          409,
          "selection.document-mismatch",
        ]);
        // Live native reads and writes stay refused at a point; the header is never stripped.
        for (const [key, request] of [["revit.detail.space-scene", { elementIds: [1] }]] as const) {
          const refused = await atPoint(key, request);
          expect([refused.status, refused.json?.error?.code]).toEqual([409, "history.read-only"]);
        }
        // Compare reads live, yet never opens a write or a live native read under a held point.
        const comparedNative = await offline.http(
          "/call",
          { key: "revit.detail.space-scene", request: { elementIds: [1] } },
          human,
          undefined,
          {
            "x-pe-history-point": pointId,
            "x-pe-history-compare": "now",
          },
        );
        expect([comparedNative.status, comparedNative.json?.error?.code]).toEqual([
          409,
          "history.read-only",
        ]);
        // Pin and picture reads are digest/UUID-addressed and read-only: a held point admits them.
        const held = { "x-pe-history-point": pointId };
        const pinAtPoint = await offline.get(`/pe/space/pins/${savedPin.id}`, human, held);
        expect(pinAtPoint.status).toBe(200);
        const sceneAtPoint = await offline.get(
          `/pe/space/scenes/${sha(scenePsc1)}/artifact`,
          human,
          held,
        );
        expect(sceneAtPoint.status).toBe(200);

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

        const damaged = await offline.get(`/pe/space/pins/${savedPin.id}`, human);
        expect(JSON.parse(new TextDecoder().decode(damaged.bytes))).toEqual({
          pin: savedPin,
          gaps: [
            { role: "chunk", sha256: beam.ref.sha256, reason: "corrupt" },
            { role: "scene", sha256: sha(scenePsc1), reason: "corrupt" },
          ],
        });

        /* ── 6. A live session present changes nothing ──────────────────────────────────── */
        await offline.connectRevit();
        const settled = wire.count();
        const withLive = await viaMcp({
          observationId: emptyId,
          question: { kind: "route", route: emptyRoute },
        });
        const withLiveHttp = await viaHttp({
          observationId: emptyId,
          question: { kind: "route", route: emptyRoute },
        });
        for (const got of [withLive, withLiveHttp]) {
          expect(got.liveSession).toBeNull();
          expect(got.provenance.observationId).toBe(emptyId);
          expect(got.answer.certified[0].verdict).toBe("CLEAR");
        }
        // A live ask over covered evidence answers from it; Compare under a held point never acquires.
        const covered = await viaHttp({
          documentKey: DOC,
          question: { kind: "route", route: emptyRoute },
        });
        expect([covered.status, covered.provenance.observationId]).toEqual(["answered", emptyId]);
        const comparedLive = await offline.http(
          "/call",
          { key: "space.query", request: { documentKey: DOC, question: route } },
          human,
          undefined,
          { "x-pe-history-point": pointId, "x-pe-history-compare": "now" },
        );
        expect([comparedLive.status, comparedLive.json?.error?.code]).toEqual([
          400,
          "read.invalid",
        ]);
        // r-host-space-query-axes: a Page asks retained evidence only. Its document alone selects
        // nothing even with Revit open, so a Pod never acquires, whatever the question needs.
        const podLive = await podCall("space.query", {
          documentKey: DOC,
          question: { kind: "route", route: { ...ROUTE, to: { ...ROUTE.to, point: [43, 10, 6] } } },
        });
        expect([podLive.status, podLive.json?.error?.code]).toEqual([400, "read.invalid"]);
        expect(wire.count() - settled, "covered or held asks never ask a connected Revit").toBe(0);
      } finally {
        await offline.close();
      }
    } finally {
      retireContext(human);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 120_000);
});
