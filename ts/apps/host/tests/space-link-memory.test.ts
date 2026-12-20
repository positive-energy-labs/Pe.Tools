/**
 * N1 real-harness proofs (real desktop host on loopback HTTP, real pe.db, real SpaceStagingInbox,
 * real Release Pe.Space.Runner, zero mocks):
 * 1. Saving the link document, changing open worksets, changing extractor version, changing Revit
 *    build, or changing element VersionGuid / representation each force a miss.
 * 2. Unsaved edits (version null) and the host document are never remembered or served.
 * 3. Rehearsals and non-acquired (approximate) captures are never remembered or served.
 * 4. Remembered linked chunks survive Host restart (same pe.db) and round-trip byte-identical via
 *    standard JSON (`SpaceLinkMemoryRequest` / `SpaceLinkMemoryResponse`) on both full observation
 *    staging and direct-picture link staging (`WritePicture`), while tampered chunks in pe.db are refused.
 * 5. Stored observations ingested after a memory-present restart stay native (re-projected `space.query`
 *    pictures have `remembered: false`, `rememberedHits: 0`, `exact` / `observed`).
 * 6. Loopback security boundary refuses anonymous, wrong service header, browser `Origin`, and cross-doc keys.
 */
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { publishStagedCapture } from "../../../packages/host-core/src/space/staging.ts";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { ROTATED_LINK, RUNNER_BINARY, encodeSolidBoxChunk, type Aabb } from "./space-fixtures.ts";
import { bootSpaceHost, peDbGet } from "./space-host.ts";
import {
  DOC,
  FENCE,
  LINK,
  hostSource,
  linkSource,
  scenePsc1,
  sha,
  snapshotOf,
  stage,
} from "./space-snapshot-fixtures.ts";

const REACH: Aabb = { minX: -10, minY: -10, minZ: -10, maxX: 40, maxY: 40, maxZ: 20 };
const HOST_BOX: Aabb = { minX: 0, minY: 0, minZ: 0, maxX: 2, maxY: 2, maxZ: 2 };
const LINK_BOX: Aabb = { minX: 5, minY: 0, minZ: 0, maxX: 7, maxY: 4, maxZ: 4 };
const REVIT_BUILD = "2025:20250410_1515(x64)";
const EXTRACTOR = "pe-space-native/1";
const DOC_VERSION = "c72d2673-9f7c-466b-a30a-98aaebf7bfef/7";
const OPEN_WORKSETS = "0,12";
type SnapshotSource = Parameters<typeof snapshotOf>[0]["sources"][number];

const loadedLinkSource = (
  linkUniqueId: string,
  documentKey: typeof LINK,
  version?: string,
): SnapshotSource =>
  ({
    ...linkSource(linkUniqueId, ROTATED_LINK, true),
    documentKey,
    openWorksets: OPEN_WORKSETS,
    revision: {
      kind: "observed",
      changeRevision: 2,
      ...(version ? { version } : {}),
      opening: { incarnationId: FENCE.incarnationId, openId: `open-${linkUniqueId}`, keyEpoch: 1 },
      basis: {
        key: documentKey,
        source: documentKey,
        fence: { incarnationId: FENCE.incarnationId, openId: `open-${linkUniqueId}`, keyEpoch: 1 },
        revision: 2,
      },
    },
  }) as SnapshotSource;

type DecodedHit = { index: number; sha256: string; bytes: Uint8Array };

async function queryMemory(
  host: { readonly baseUrl: string; readonly serviceName: string },
  who: ReturnType<typeof mintContext> | null,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const res = await fetch(`${host.baseUrl}/api/revit/space-memory`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
      ...(who ? { [HOST_CONTEXT_HEADER]: reveal(who) } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  let hits: DecodedHit[] = [];
  if (res.status === 200) {
    const json = (await res.json()) as {
      hits: Array<{ index: number; sha256: string; bytes: string }>;
    };
    hits = json.hits.map((h) => ({
      index: h.index,
      sha256: h.sha256,
      bytes: new Uint8Array(Buffer.from(h.bytes, "base64")),
    }));
  }
  return { status: res.status, hits };
}

describe("N1: cross-session remembered linked geometry in Host's existing store", () => {
  test("invalidates on link save, worksets, extractor, revit build, versionGuid; refuses host, unsaved edits, tamper; survives restart", async () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
    const stateRoot = join(tmpdir(), `pe-n1-link-mem-${randomUUID()}`);
    const human = mintContext({ kind: "human", via: "local" });
    const hostChunk = encodeSolidBoxChunk({
      docKey: DOC,
      elementId: 101,
      uniqueId: "host-duct-1",
      category: "Ducts",
      box: HOST_BOX,
    });
    const linkChunk = encodeSolidBoxChunk({
      docKey: LINK,
      elementId: 201,
      uniqueId: "link-beam-1",
      category: "Structural Framing",
      box: LINK_BOX,
    });
    const approxChunk = encodeSolidBoxChunk({
      docKey: LINK,
      elementId: 202,
      uniqueId: "link-approx-1",
      category: "Structural Framing",
      box: { minX: 10, minY: 0, minZ: 0, maxX: 12, maxY: 2, maxZ: 2 },
    });

    let nextReply: unknown = null;
    const boot = () =>
      bootSpaceHost({
        stateRoot,
        doc: DOC,
        fence: FENCE,
        sessions: true,
        reply: (key) => (key === "revit.detail.space-scene" ? nextReply : null),
      });

    // Session 1: ingest a completed native capture containing host + clean link + approximate element.
    const host1 = await boot();
    try {
      const cleanLink = loadedLinkSource("inst-1", LINK, DOC_VERSION);
      const unsavedLink = loadedLinkSource("inst-unsaved", "doc-space-unsaved-link" as typeof LINK);
      const unsavedChunk = encodeSolidBoxChunk({
        docKey: "doc-space-unsaved-link",
        elementId: 301,
        uniqueId: "unsaved-beam-1",
        category: "Structural Framing",
        box: LINK_BOX,
      });
      const rehearsalChunk = encodeSolidBoxChunk({
        docKey: LINK,
        elementId: 203,
        uniqueId: "link-rehearsal-1",
        category: "Structural Framing",
        box: LINK_BOX,
      });
      const snap = {
        ...snapshotOf({
          token: "n1-s1",
          revision: 9,
          observedAt: "2026-12-20T12:00:00Z",
          reach: REACH,
          sources: [hostSource(9), cleanLink, unsavedLink],
          placed: [
            {
              sourceIndex: 0,
              elements: [
                {
                  elementId: 101,
                  subjectUniqueId: "host-duct-1",
                  chunkSha256: hostChunk.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: HOST_BOX,
                  category: "Ducts",
                },
              ],
            },
            {
              sourceIndex: 1,
              elements: [
                {
                  elementId: 201,
                  subjectUniqueId: "link-beam-1",
                  chunkSha256: linkChunk.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: LINK_BOX,
                  category: "Structural Framing",
                },
                {
                  elementId: 202,
                  subjectUniqueId: "link-approx-1",
                  chunkSha256: approxChunk.ref.sha256,
                  outcome: "approximate",
                  reason: "none",
                  hostBox: { minX: 10, minY: 0, minZ: 0, maxX: 12, maxY: 2, maxZ: 2 },
                  category: "Structural Framing",
                },
              ],
            },
            {
              sourceIndex: 2,
              elements: [
                {
                  elementId: 301,
                  subjectUniqueId: "unsaved-beam-1",
                  chunkSha256: unsavedChunk.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: LINK_BOX,
                  category: "Structural Framing",
                },
              ],
            },
          ],
          chunks: [hostChunk.ref, linkChunk.ref, approxChunk.ref, unsavedChunk.ref],
        }),
        revitBuild: REVIT_BUILD,
        extractorVersion: EXTRACTOR,
      };
      const staged = stage(host1.stateDir, {
        snapshot: snap,
        chunks: [
          hostChunk.chunk.bytes,
          linkChunk.chunk.bytes,
          approxChunk.chunk.bytes,
          unsavedChunk.chunk.bytes,
        ],
      });
      nextReply = { evidence: { documentKey: DOC, staging: staged.receipt } };
      const ingested = await host1.http(
        "/call",
        { key: "revit.detail.space-scene", request: { uniqueIds: ["host-duct-1"] } },
        human,
        { document: DOC },
      );
      expect(ingested.status, ingested.text).toBe(200);

      // Rehearsal snapshot (origin.kind === "rehearsal") must never be indexed into link memory.
      const rehearsalSnap = {
        ...snapshotOf({
          token: "n1-s1-rehearsal",
          revision: 9,
          observedAt: "2026-12-20T12:01:00Z",
          reach: REACH,
          sources: [hostSource(9), cleanLink],
          placed: [
            { sourceIndex: 0, elements: [] },
            {
              sourceIndex: 1,
              elements: [
                {
                  elementId: 203,
                  subjectUniqueId: "link-rehearsal-1",
                  chunkSha256: rehearsalChunk.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: LINK_BOX,
                  category: "Structural Framing",
                },
              ],
            },
          ],
          chunks: [rehearsalChunk.ref],
        }),
        revitBuild: REVIT_BUILD,
        extractorVersion: EXTRACTOR,
      };
      const rehStaged = stage(host1.stateDir, {
        snapshot: rehearsalSnap,
        chunks: [rehearsalChunk.chunk.bytes],
      });
      const rehPublished = await host1.run(
        publishStagedCapture(rehStaged.receipt, {
          kind: "rehearsal",
          run: randomUUID(),
          recipeSha256: "a".repeat(64),
          inputs: [],
        }),
      );
      expect(rehPublished).toBeTruthy();
    } finally {
      await host1.close();
    }

    // Session 2: fresh Host restart over the same pe.db (cross-session durability).
    const host2 = await boot();
    try {
      const baseAsk = {
        revitBuild: REVIT_BUILD,
        extractorVersion: EXTRACTOR,
        sourceDocumentKey: LINK,
        documentVersion: DOC_VERSION,
        openWorksets: OPEN_WORKSETS,
        keys: [
          {
            sourceDocumentKey: LINK,
            uniqueId: "link-beam-1",
            versionGuid: linkChunk.ref.key.versionGuid,
            representation: "native-mesh",
          },
          {
            sourceDocumentKey: LINK,
            uniqueId: "link-approx-1",
            versionGuid: approxChunk.ref.key.versionGuid,
            representation: "native-mesh",
          },
          {
            sourceDocumentKey: LINK,
            uniqueId: "link-rehearsal-1",
            versionGuid: `ver-link-rehearsal-1`,
            representation: "native-mesh",
          },
        ],
      };

      // Exact match hits link-beam-1 byte-identically; approximate element never indexed/served.
      const exact = await queryMemory(host2, human, baseAsk);
      expect(exact.status).toBe(200);
      expect(exact.hits).toHaveLength(1);
      expect(exact.hits[0]!.index).toBe(0);
      expect(exact.hits[0]!.sha256).toBe(linkChunk.ref.sha256);
      expect(Buffer.compare(exact.hits[0]!.bytes, linkChunk.chunk.bytes)).toBe(0);

      // Saving the link document (new save count or new VersionGUID) forces a miss.
      expect(
        (
          await queryMemory(host2, human, {
            ...baseAsk,
            documentVersion: "c72d2673-9f7c-466b-a30a-98aaebf7bfef/8",
          })
        ).hits,
      ).toHaveLength(0);
      expect(
        (
          await queryMemory(host2, human, {
            ...baseAsk,
            documentVersion: "00000000-0000-0000-0000-000000000099/7",
          })
        ).hits,
      ).toHaveLength(0);

      // Different open worksets forces a miss.
      expect(
        (await queryMemory(host2, human, { ...baseAsk, openWorksets: "0" })).hits,
      ).toHaveLength(0);
      expect((await queryMemory(host2, human, { ...baseAsk, openWorksets: "" })).hits).toHaveLength(
        0,
      );

      // Different extractor version forces a miss.
      expect(
        (
          await queryMemory(host2, human, {
            ...baseAsk,
            extractorVersion: "pe-space-native/2",
          })
        ).hits,
      ).toHaveLength(0);

      // Different Revit build forces a miss.
      expect(
        (
          await queryMemory(host2, human, {
            ...baseAsk,
            revitBuild: "2026:20260101_0000(x64)",
          })
        ).hits,
      ).toHaveLength(0);

      // Different element VersionGuid or representation forces a miss; mismatched key sourceDocumentKey returns 400.
      expect(
        (
          await queryMemory(host2, human, {
            ...baseAsk,
            keys: [
              {
                sourceDocumentKey: LINK,
                uniqueId: "link-beam-1",
                versionGuid: "lv-changed",
                representation: "native-mesh",
              },
              {
                sourceDocumentKey: LINK,
                uniqueId: "link-beam-1",
                versionGuid: linkChunk.ref.key.versionGuid,
                representation: "native-curves",
              },
            ],
          })
        ).hits,
      ).toHaveLength(0);
      expect(
        (
          await queryMemory(host2, human, {
            ...baseAsk,
            keys: [{ ...baseAsk.keys[0]!, sourceDocumentKey: DOC }],
          })
        ).status,
      ).toBe(400);

      // Host document is NEVER served (even under its own saved version & worksets).
      expect(
        (
          await queryMemory(host2, human, {
            ...baseAsk,
            sourceDocumentKey: DOC,
            documentVersion: "v1",
            openWorksets: "",
            keys: [
              {
                sourceDocumentKey: DOC,
                uniqueId: "host-duct-1",
                versionGuid: hostChunk.ref.key.versionGuid,
                representation: "native-mesh",
              },
            ],
          })
        ).hits,
      ).toHaveLength(0);

      // Unsaved edits: empty documentVersion is refused 400, and the unsaved link was never indexed.
      expect((await queryMemory(host2, human, { ...baseAsk, documentVersion: "" })).status).toBe(
        400,
      );
      expect(
        (
          await queryMemory(host2, human, {
            ...baseAsk,
            sourceDocumentKey: "doc-space-unsaved-link",
            documentVersion: "any/1",
            keys: [
              {
                sourceDocumentKey: "doc-space-unsaved-link",
                uniqueId: "unsaved-beam-1",
                versionGuid: "ver-unsaved-beam-1",
                representation: "native-mesh",
              },
            ],
          })
        ).hits,
      ).toHaveLength(0);

      // Loopback security boundary: anonymous, wrong service header, and browser Origin are refused 403.
      expect((await queryMemory(host2, null, baseAsk)).status).toBe(403);
      expect(
        (
          await queryMemory(host2, human, baseAsk, {
            [HOST_RUNTIME_SERVICE_HEADER]: "wrong-service",
          })
        ).status,
      ).toBe(403);
      expect(
        (await queryMemory(host2, human, baseAsk, { origin: "http://evil.local" })).status,
      ).toBe(403);

      // Direct-picture link-only staging (WritePicture path): stores link chunks in existing store
      // without creating a space_obs record, and puts scene.psc1 in HeavyReadCache.
      const obsBefore = peDbGet<{ n: number }>(
        host2,
        "SELECT count(*) AS n FROM kv WHERE ns = 'space_obs'",
      )!.n;
      const picLinkChunk = encodeSolidBoxChunk({
        docKey: LINK,
        elementId: 209,
        uniqueId: "link-pic-only-1",
        category: "Structural Framing",
        box: LINK_BOX,
      });
      const picSnap = {
        ...snapshotOf({
          token: "n1-pic-link",
          revision: 9,
          observedAt: "2026-12-20T12:05:00Z",
          reach: REACH,
          sources: [hostSource(9), loadedLinkSource("inst-1", LINK, DOC_VERSION)],
          placed: [
            { sourceIndex: 0, elements: [] },
            {
              sourceIndex: 1,
              elements: [
                {
                  elementId: 209,
                  subjectUniqueId: "link-pic-only-1",
                  chunkSha256: picLinkChunk.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: LINK_BOX,
                  category: "Structural Framing",
                },
              ],
            },
          ],
          chunks: [picLinkChunk.ref],
        }),
        searches: [],
        revitBuild: REVIT_BUILD,
        extractorVersion: EXTRACTOR,
      };
      const picStaged = stage(host2.stateDir, {
        snapshot: picSnap,
        chunks: [picLinkChunk.chunk.bytes],
        scene: scenePsc1,
        linkMemoryOnly: true,
      });
      nextReply = {
        scene: { remembered: false, work: { rememberedHits: 0 } },
        evidence: { documentKey: DOC, staging: picStaged.receipt },
      };
      const picRes = await host2.http(
        "/call",
        { key: "revit.detail.space-scene", request: { elementIds: [101], picture: true } },
        human,
        { document: DOC },
      );
      expect(picRes.status, picRes.text).toBe(200);
      expect(picRes.json.evidence.observationId).toBeNull();
      expect(
        peDbGet<{ n: number }>(host2, "SELECT count(*) AS n FROM kv WHERE ns = 'space_obs'")!.n,
      ).toBe(obsBefore);
      expect((await host2.get(`/pe/space/scenes/${sha(scenePsc1)}/artifact`, human)).status).toBe(
        200,
      );
      const picHit = await queryMemory(host2, human, {
        ...baseAsk,
        keys: [
          {
            sourceDocumentKey: LINK,
            uniqueId: "link-pic-only-1",
            versionGuid: picLinkChunk.ref.key.versionGuid,
            representation: "native-mesh",
          },
        ],
      });
      expect(picHit.hits).toHaveLength(1);
      expect(picHit.hits[0]!.sha256).toBe(picLinkChunk.ref.sha256);
      expect(Buffer.compare(picHit.hits[0]!.bytes, picLinkChunk.chunk.bytes)).toBe(0);

      // N1-R2 Host witness: stored observations ingested after a memory-present restart always stay
      // native (no remembered flag on snapshot; re-projected space.query reports remembered=false).
      const obsSnap = {
        ...snapshotOf({
          token: "n1-obs-native",
          revision: 9,
          observedAt: "2026-12-20T12:10:00Z",
          reach: REACH,
          sources: [hostSource(9), loadedLinkSource("inst-1", LINK, DOC_VERSION)],
          placed: [
            {
              sourceIndex: 0,
              elements: [
                {
                  elementId: 101,
                  subjectUniqueId: "host-duct-1",
                  chunkSha256: hostChunk.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: HOST_BOX,
                  category: "Ducts",
                },
              ],
            },
            {
              sourceIndex: 1,
              elements: [
                {
                  elementId: 201,
                  subjectUniqueId: "link-beam-1",
                  chunkSha256: linkChunk.ref.sha256,
                  outcome: "acquired",
                  reason: "none",
                  hostBox: LINK_BOX,
                  category: "Structural Framing",
                },
              ],
            },
          ],
          chunks: [hostChunk.ref, linkChunk.ref],
        }),
        focusReadings: [
          {
            subject: {
              documentKey: DOC,
              placement: { hostDocumentKey: DOC, linkUniqueId: null },
              subjectUniqueId: "host-duct-1",
            },
            status: "present",
            bounds: HOST_BOX,
          },
        ],
        revitBuild: REVIT_BUILD,
        extractorVersion: EXTRACTOR,
      };
      const obsStaged = stage(host2.stateDir, {
        snapshot: obsSnap,
        chunks: [hostChunk.chunk.bytes, linkChunk.chunk.bytes],
      });
      nextReply = { evidence: { documentKey: DOC, staging: obsStaged.receipt } };
      const obsIngest = await host2.http(
        "/call",
        { key: "revit.detail.space-scene", request: { uniqueIds: ["host-duct-1"] } },
        human,
        { document: DOC },
      );
      expect(obsIngest.status, obsIngest.text).toBe(200);
      const reproj = await host2.http(
        "/call",
        {
          key: "space.query",
          request: {
            documentKey: DOC,
            observationId: obsIngest.json.evidence.observationId,
            question: {
              kind: "scene",
              scene: {
                focus: [
                  {
                    documentKey: DOC,
                    placement: { hostDocumentKey: DOC, linkUniqueId: null },
                    subjectUniqueId: "host-duct-1",
                  },
                ],
                contextPaddingFt: 5,
                contextRepresentation: "meshes",
              },
            },
          },
        },
        human,
        { document: DOC },
      );
      expect(reproj.status, reproj.text).toBe(200);
      expect(reproj.json.status).toBe("answered");
      expect(reproj.json.selection.origin).toBe("observed");
      expect(reproj.json.answer.artifact.scene.remembered).toBe(false);
      expect(reproj.json.answer.artifact.scene.work.rememberedHits).toBe(0);
      expect(reproj.json.answer.artifact.scene.completeness.class).toBe("exact");

      // Tampering 1 byte of a stored chunk in pe.db (same length!) causes verified lookup to refuse it.
      const rw = new DatabaseSync(host2.dbPath);
      try {
        const corrupted = new Uint8Array(linkChunk.chunk.bytes);
        corrupted[corrupted.byteLength - 1]! ^= 0x01;
        rw.prepare("UPDATE geometry_chunk SET bytes = ? WHERE sha = ?").run(
          corrupted,
          linkChunk.ref.sha256,
        );
      } finally {
        rw.close();
      }
      const afterTamper = await queryMemory(host2, human, baseAsk);
      expect(afterTamper.status).toBe(200);
      expect(afterTamper.hits).toHaveLength(0);
    } finally {
      await host2.close();
      retireContext(human);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
