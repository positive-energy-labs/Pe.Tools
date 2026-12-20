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
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { reveal } from "@pe/host-contracts/credential-read";
import { sha256Hex } from "@pe/host-core";
import { findOpenSharedPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { eq } from "drizzle-orm";
import {
  mintContext,
  mintPageLoad,
  PAGE_LOAD_HEADER,
  retireContext,
} from "../src/page-identity.ts";
import { bootSpaceHost, type WireLog } from "./space-host.ts";
import { ROTATED_LINK, RUNNER_BINARY } from "./space-fixtures.ts";
import {
  DOC,
  EMPTY,
  EMPTY_ROUTE,
  FENCE,
  LINK,
  LINKED,
  OCCUPIED,
  ROUTE,
  beam,
  direct,
  hostSource,
  linkSource,
  linkedSources,
  occupiedSnapshot,
  scenePsc1,
  sha,
  snapshotOf,
  stage,
  withoutTimings,
} from "./space-snapshot-fixtures.ts";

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
        // The link `occupiedSnapshot` captures is loaded at revision 5: the roster says so.
        roster: () => LINKED,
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
            observationIds: [occupiedId],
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
        // Full-clear only over complete coverage: the same clear path with one deferred element in
        // the pin's own omissions is not a proof of clearance, so the host stores a sample.
        const deferred = { placement: { hostDocumentKey: DOC }, reason: "deferred", count: 1 };
        const partial = await live.http(
          "/pe/space/pins",
          { ...pin, ...clearPath, measurement: derive, omissions: [deferred] },
          human,
        );
        expect(partial.status, partial.text).toBe(200);
        expect(partial.json.measurement).toMatchObject({
          by: "host",
          verdict: "sampled-gap",
          method: "engine-sweep",
          obstructions: [],
        });
        expect(partial.json.omissions).toEqual([deferred]);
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
            sources: linkedSources(),
            placed: [],
            chunks: [],
          }),
        });
        pendingReply = { evidence: { documentKey: DOC, staging: empty.receipt } };
        // A live ask (document only): the engine proves the retained capture misses this corridor,
        // so the host acquires the box the engine names once, then answers from the new capture.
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
        // Section 6 reconnects Revit at the same model state: the link still loaded at 5.
        roster: () => LINKED,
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
        const projection = {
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
              bounds: OCCUPIED,
            },
          },
        };
        const projected = await viaHttp(projection);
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
        // A repeat names the pictures the cache holds, so Pe.Space stages none. Cached bytes damaged
        // in between (same length) are never served: the read re-draws and heals them.
        const cachedPath = findBlob(
          join(offline.stateDir, "disposable"),
          projected.answer.artifact.id,
        );
        flipLastByte(cachedPath);
        expect((await viaHttp(projection)).answer).toEqual(projected.answer);
        const healed = await offline.get(
          `/pe/space/scenes/${projected.answer.artifact.id}/artifact`,
          human,
        );
        expect(healed.status).toBe(200);
        expect(sha(healed.bytes)).toBe(projected.answer.artifact.id);
        expect(sha(readFileSync(cachedPath))).toBe(projected.answer.artifact.id);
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
        expect(emptyAnswer.selection).toEqual({
          intent: "live",
          point: null,
          origin: "observed",
          alternative: null,
          laterEvidence: [],
        });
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
        // The newest model state at that basis is the one Revit read last in this opening (the
        // 10:31 empty capture, links loaded), whatever order the host committed them in
        // (`rev-s1-commit-order-newest`): the later-committed 10:29 unloaded-link capture never
        // stands in. The 10:30 capture read the same state, so both answer it together.
        expect(exactBasis.status).toBe("answered");
        expect(exactBasis.provenance.observationIds).toEqual([occupiedId, emptyId].toSorted());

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
          origin: "observed",
          alternative: null,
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
        // Without the document named the point names its own: its saved route answer, given from
        // exactly the named capture, is returned unchanged rather than replayed.
        const replayed = await atPoint("space.query", {
          observationId: occupiedId,
          question: route,
        });
        expect(replayed.json.selection).toEqual(pointLabel("saved"));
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
        // An explicit analysis crosses only to later evidence of the point's own model state: the
        // empty capture read the same host and links, so it answers, named as later evidence ...
        const later = await atPoint("space.query", {
          documentKey: DOC,
          observationId: emptyId,
          intent: "analysis",
          question: beyond,
        });
        expect([later.json.status, later.json.selection?.laterEvidence]).toEqual([
          "answered",
          [emptyId],
        ]);
        // ... while the capture that saw the link unloaded never stands in for it.
        const unloadedLater = await atPoint("space.query", {
          documentKey: DOC,
          observationId: sceneOnlyId,
          intent: "analysis",
          question: beyond,
        });
        expect([
          unloadedLater.json.status,
          unloadedLater.json.gap?.kind,
          unloadedLater.json.answer,
        ]).toEqual(["gap", "incompatible-evidence", null]);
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
        // `w5-dead-history-compare-header`: Decision Compare owns live-versus-point, so the retired
        // `x-pe-history-compare: now` header no longer escapes a held point; the point answers.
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
        expect([compared.status, compared.json.status, compared.json.gap?.kind]).toEqual([
          200,
          "gap",
          "outside-point",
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

        const flipped = new Uint8Array(beam.chunk.bytes);
        flipped[flipped.length - 1] ^= 0xff;
        const chunks = peDbSchema.geometryChunk;
        const changed = findOpenSharedPeDb(offline.dbPath)?.transaction(
          "damage retained beam",
          (tx) =>
            tx
              .update(chunks)
              .set({ bytes: flipped })
              .where(eq(chunks.sha, sha256Hex(beam.chunk.bytes)))
              .returning({ sha: chunks.sha })
              .get(),
        );
        expect(changed?.sha).toBe(beam.ref.sha256);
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
        // A live ask reads the model state Revit read last in this opening (the 10:31 capture and
        // the 10:30 one that read the same host and links), never the 10:29 unloaded-link one the
        // host merely committed later (`rev-s1-commit-order-newest`). The 10:30 capture's chunk was
        // corrupted above, so that state answers a named gap, and still never acquires.
        const covered = await viaHttp({
          documentKey: DOC,
          question: { kind: "route", route: emptyRoute },
        });
        expect([covered.status, covered.gap?.kind, covered.gap?.chunkSha256]).toEqual([
          "gap",
          "corrupt-chunk",
          beam.ref.sha256,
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

  test("a point never serves a saved answer given at another model state; the earlier point keeps its own", async () => {
    const stateRoot = join(tmpdir(), `pe-space-saved-basis-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    let linkRevision = 5;
    let pendingReply: unknown = null;
    const live = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      reply: (key) => (key.startsWith("revit.detail.space-") ? pendingReply : null),
      roster: () => ({
        ...LINKED,
        links: LINKED.links.map((link) => ({ ...link, revision: linkRevision })),
      }),
    });
    /** `occupiedSnapshot` with both link placements read at `revision`. */
    const captureAt = async (revision: number, observedAt: string) => {
      const snapshot = structuredClone(occupiedSnapshot(`saved-basis-${revision}`)) as any;
      snapshot.observedAt = observedAt;
      for (const source of snapshot.basis.sources.slice(1)) {
        source.revision.changeRevision = revision;
        source.revision.basis.revision = revision;
      }
      const staged = stage(live.stateDir, { snapshot, chunks: [beam.chunk.bytes] });
      pendingReply = { evidence: { documentKey: DOC, staging: staged.receipt } };
      const res = await live.http(
        "/call",
        { key: "revit.detail.space-scene", request: { elementIds: [1] } },
        human,
        { document: DOC },
      );
      expect(res.status, res.text).toBe(200);
      return res.json.evidence.observationId as string;
    };
    const point = async () => {
      const res = await live.http("/pe/history", { kind: "captured", document: DOC }, human);
      expect(res.status, res.text).toBe(200);
      return res.json.id as string;
    };
    const ask = async (intent: string | undefined, at?: string) => {
      const res = await live.http(
        "/call",
        {
          key: "space.query",
          request: { documentKey: DOC, intent, question: { kind: "route", route: ROUTE } },
        },
        human,
        at ? undefined : { document: DOC },
        at ? { "x-pe-history-point": at } : {},
      );
      return [
        res.status,
        res.json.status ?? res.json.error?.code,
        res.json.provenance?.observationId,
      ];
    };
    try {
      const at5 = await captureAt(5, "2026-12-16T10:30:00Z");
      expect(await ask(undefined)).toEqual([200, "answered", at5]);
      const p1 = await point();
      // Revit reports the link at 6 (the host revision stands), then it is captured there.
      linkRevision = 6;
      await live.rosterChanged();
      const at6 = await captureAt(6, "2026-12-16T10:31:00Z");
      const p2 = await point();

      expect(await ask("saved", p1)).toEqual([200, "answered", at5]);
      expect(await ask("saved", p2)).toEqual([409, "history.unavailable", undefined]);
      for (const intent of ["analysis", undefined])
        expect(await ask(intent, p2)).toEqual([200, "answered", at6]);
    } finally {
      await live.close();
      retireContext(human);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 120_000);
});
