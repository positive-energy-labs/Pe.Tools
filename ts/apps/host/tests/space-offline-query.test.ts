import { runHost } from "./run-helpers.ts";
import { randomUUID } from "node:crypto";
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
import { sha256Hex } from "@pe/host-core";
import { findOpenSharedPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { eq } from "drizzle-orm";
import { mintContext, retireContext } from "../src/page-identity.ts";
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
    const cache = join(stateRoot, "state", "cache");
    for (const name of ["space-scenes", "space-linked-geometry", "toolbar"]) {
      mkdirSync(join(cache, name), { recursive: true });
      writeFileSync(join(cache, name, "kept.bin"), "x");
    }
    try {
      let pendingReply: unknown = null;
      const live = await bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: true,
        reply: (key) => (key.startsWith("revit.detail.space-") ? pendingReply : null),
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
        const dated = await call("space.query", {
          documentKey: DOC,
          observationId: occupiedId,
          question: { kind: "route", route: ROUTE },
        });
        expect(dated.json.status).toBe("answered");
        expect(dated.json).not.toEqual(recordedRoute);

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
        const again = await call("space.query", liveAsk);
        expect([again.json.status, again.json.provenance.observationId]).toEqual([
          "answered",
          emptyId,
        ]);
        expect(live.wire.keys().length - before).toBe(1);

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

        const tampered = stage(live.stateDir, {
          snapshot: occupiedSnapshot(),
          chunks: [beam.chunk.bytes],
        });
        flipLastByte(join(tampered.folder, "chunks", `${beam.ref.sha256}.pesg`));
        pendingReply = { evidence: { documentKey: DOC, staging: tampered.receipt } };
        const refusedIngest = await call("revit.detail.space-scene", { elementIds: [1] });
        expect(refusedIngest.status).toBe(502);
        expect(refusedIngest.text).toContain("does not match its receipt digest");
        expect(live.logs.at(-1)?.annotations).toMatchObject({
          "http.status": 502,
          "http.refusal": "native.staging",
        });
        expect(live.logs.map((line) => String(line.message))).toContainEqual(
          expect.stringMatching(
            /^door\.failed problem=native\.staging status=502 reason=.*does not match its receipt digest/,
          ),
        );
        await expect
          .poll(() => readdirSync(cache).filter((name) => name !== "space-staging"))
          .toEqual(["toolbar"]);
        expect(existsSync(tampered.folder)).toBe(false);
      } finally {
        await live.close();
      }

      const offline = await bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: false,
        reply: () => null,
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
              slug: "space-pod",
              title: "Space Pod",
              html: "<!doctype html><html><body>pod</body></html>",
            },
          },
          human,
        );
        expect([200, 202], published.text).toContain(published.status);
        const kept = await runHost(mcp, "captures.list", {});
        expect(kept.isError, kept.text).toBe(false);
        expect(
          Array.isArray((kept.parsed.result as { captures: unknown[] }).captures),
          kept.text,
        ).toBe(true);
        const podCall = (key: string, request: unknown, extra: Record<string, string> = {}) =>
          offline.http(
            "/call",
            { key, request },
            human,
            { document: DOC },
            { "x-pe-page": "space-pod", ...extra },
          );
        const viaPod = async (input: unknown) => {
          const res = await podCall("space.query", input);
          expect(res.status, res.text).toBe(200);
          return res.json as Record<string, any>;
        };

        const route = { kind: "route", route: ROUTE };
        const want = await direct(
          { ...occupiedSnapshot(occupiedId), observationId: occupiedId },
          route,
        );
        expect(want.status).toBe("answered");
        expect(want.route.certified[0].verdict).toBe("CLEAR");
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
        const unselected = await offline.http(
          "/call",
          { key: "space.query", request: { documentKey: DOC, question: route } },
          human,
        );
        expect(unselected.status, unselected.text).toBe(200);
        expect(unselected.json).toMatchObject({
          asOf: "last-capture",
          status: "answered",
          liveSession: null,
          provenance: { basis: { key: DOC, revision: 9 }, observedAt: "2026-12-16T10:31:00.000Z" },
        });
        expect(unselected.json.answer.certified[0].verdict).toBe("CLEAR");
        const neverCaptured = await offline.http(
          "/call",
          {
            key: "space.query",
            request: { documentKey: DOC.replace(/.$/, "x"), question: route },
          },
          human,
        );
        expect(neverCaptured.status, neverCaptured.text).toBe(200);
        expect(neverCaptured.json).toMatchObject({
          asOf: "last-capture",
          status: "gap",
          gap: { kind: "missing-observation" },
        });
        expect(neverCaptured.json.gap.reason).toContain("openDocument");
        for (const chosen of [insideGot, emptyAnswer]) expect(chosen.asOf).toBe("chosen");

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
        expect(exactBasis.status).toBe("answered");
        expect(exactBasis.provenance.observationIds).toEqual([occupiedId, emptyId].toSorted());
        expect(unselected.json.provenance.observationIds).toEqual(
          exactBasis.provenance.observationIds,
        );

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
            expect(got.provenance.basis).toMatchObject(own);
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
        const saved = await atPoint("space.query", { documentKey: DOC, question: route });
        expect(saved.status, saved.text).toBe(200);
        expect(saved.json).toEqual({ ...recordedRoute, selection: pointLabel("saved") });
        const savedByCapture = await atPoint("space.query", {
          documentKey: DOC,
          observationId: occupiedId,
          question: route,
        });
        expect(savedByCapture.json).toEqual(saved.json);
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
        const notSaved = await atPoint("space.query", {
          documentKey: DOC,
          intent: "saved",
          question: never,
        });
        expect([notSaved.status, notSaved.json?.error?.code]).toEqual([409, "history.unavailable"]);
        const replayed = await atPoint("space.query", {
          observationId: occupiedId,
          question: route,
        });
        expect(replayed.json.selection).toEqual(pointLabel("saved"));
        expect(withoutTimings(replayed.json.answer)).toEqual(withoutTimings(want.route));
        const beyond = { kind: "route", route: EMPTY_ROUTE };
        const unreached = await atPoint("space.query", { documentKey: DOC, question: beyond });
        expect([unreached.status, unreached.json.status, unreached.json.gap?.kind]).toEqual([
          200,
          "gap",
          "outside-reach",
        ]);
        expect(unreached.json.selection).toEqual(pointLabel("analysis"));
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
        const podAtPoint = await podCall(
          "space.query",
          { documentKey: DOC, question: route },
          { "x-pe-history-point": pointId },
        );
        expect(podAtPoint.status, podAtPoint.text).toBe(200);
        expect(podAtPoint.json).toEqual(saved.json);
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
        for (const [key, request] of [["revit.detail.space-scene", { elementIds: [1] }]] as const) {
          const refused = await atPoint(key, request);
          expect([refused.status, refused.json?.error?.code]).toEqual([409, "history.read-only"]);
        }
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
        expect(offline.logs.map((line) => String(line.message))).toContainEqual(
          expect.stringMatching(
            /^space\.answer kind=route status=gap ms=\d+ gap=corrupt-chunk reason=/,
          ),
        );
        expect(corrupt.gap.chunkSha256).toBe(beam.ref.sha256);
        expect(wire.count(), "offline answers send nothing to Revit").toBe(0);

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
        expect(wire.count() - settled, "held asks never ask a connected Revit").toBe(0);
        const covered = await viaHttp({
          documentKey: DOC,
          question: { kind: "route", route: emptyRoute },
        });
        expect([covered.status, covered.gap?.kind, covered.gap?.chunkSha256]).toEqual([
          "gap",
          "corrupt-chunk",
          beam.ref.sha256,
        ]);
        const podLive = await viaPod({
          documentKey: DOC,
          question: { kind: "route", route: emptyRoute },
        });
        expect(podLive).toEqual(covered);
        expect(
          wire.keys().slice(settled),
          "each live ask over a damaged chunk reads the model once, and this Revit returns no capture",
        ).toEqual(["revit.detail.space-scene", "revit.detail.space-scene"]);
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
