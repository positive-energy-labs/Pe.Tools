// J5 seed (driven by tests/e2e/j5-picture.ts): one retained observation, ingested by the host's own Space ingest.
//   PE_LANE=dev PE_HOST_RUNTIME_ROOT=<state> node --import jiti/register apps/host/scripts/j5-seed.ts <scene.psc1>
//   ... j5-seed.ts --world
// `<scene.psc1>`: the Chadds East Garage RV-7 capture, every element deferred (no geometry kept), so
// the engine can certify nothing in it. `--world`: three host solids with their geometry chunks, so
// Pe.Space answers sweeps and scene questions over real evidence (`subject` duct, `beam`, `pipe`).
// Writes a private staging folder exactly as the C# `SpaceStaging` writer leaves it (snapshot.json +
// scene.psc1 under <state>/cache/space-staging/<token>/) and hands the receipt to `ingestSpaceStaging`,
// the function the `/call` route runs on every native Space answer: the desktop core verifies the
// bytes, publishes the observation and its scene into this state's `pe.db` + CAS, and removes the
// folder (the J4 path of apps/host/tests/space-offline-query.test.ts). There is no Revit here, so the
// selection is the exact observation (`live` intent, no History point). Prints one JSON line:
// { observationId, scene (null for --world: ask Pe.Space for one), basis, subject, boxes? }.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RevitTransport } from "@pe/host-core";
import { ingestSpaceStaging } from "@pe/host-core/space";
import { boxCorners, encodeSolidBoxChunk, type Aabb } from "../tests/space-fixtures.ts";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Effect, Layer, Stream } from "effect";
import { desktopHostLayer } from "../src/compose.ts";
import { desktopPeDbPath, resolveDesktopHostConfig } from "../src/desktop-config.ts";

const [arg] = process.argv.slice(2);
if (!arg || !process.env.PE_HOST_RUNTIME_ROOT)
  throw Error("usage: PE_HOST_RUNTIME_ROOT=<state> j5-seed.ts <scene.psc1> | --world");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const FENCE = { incarnationId: "inc-j5", openId: "open-j5", keyEpoch: 1 };
const basisOf = (key: string, revision: number) => ({ key, source: key, fence: FENCE, revision });
type Seed = {
  doc: string;
  revision: number;
  snapshot: object;
  chunks: Uint8Array[];
  scene: Uint8Array | null;
  subject: string;
  boxes?: Record<string, Aabb>;
};

function chaddsSeed(scenePath: string): Seed {
  const scene = new Uint8Array(readFileSync(scenePath));
  const metaLength = new DataView(scene.buffer, scene.byteOffset).getUint32(4, true);
  const meta = JSON.parse(new TextDecoder().decode(scene.subarray(8, 8 + metaLength)));

  // The scene's own host document; the opening fence is this seed's scripted session.
  const DOC: string = meta.evidence.documentKey;
  const REVISION = meta.evidence.revision ?? 1;
  const RV7 = meta.elements.find((e: any) => e.handle.elementId === 6953852);
  if (!RV7) throw Error("The scene does not hold RV-7 (6953852)");

  // C# `SpaceObservationSnapshot` for the scene's own sources: host and loaded link read, three unloaded.
  const sources = meta.evidence.sources.map((s: any) => ({
    placement: s.placement,
    documentKey: s.documentKey || `unloaded:${s.placement.linkUniqueId}`,
    revision:
      s.availability === "loaded"
        ? {
            kind: "observed",
            changeRevision: s.placement.linkUniqueId ? 0 : REVISION,
            version: s.revision.version,
            opening: FENCE,
            basis: basisOf(s.documentKey, s.placement.linkUniqueId ? 0 : REVISION),
          }
        : { kind: "unavailable", reason: "source-unread" },
    toHost: s.toHost,
    availability: s.availability,
    openWorksets: "",
  }));
  const bounds = meta.bounds;
  const reach = { ...bounds };
  const placed = (index: number) =>
    meta.elements
      .filter(
        (e: any) =>
          (e.handle.linkInstanceUniqueId ?? null) === sources[index].placement.linkUniqueId,
      )
      .map((e: any) => ({
        elementId: e.handle.elementId,
        subjectUniqueId: e.handle.uniqueId,
        chunkSha256: null,
        // No native chunks are retained by this seed: replay cannot certify any of them.
        outcome: "deferred",
        reason: "none",
      }));
  const snapshot = {
    schemaVersion: 1,
    observationId: "producer",
    observedAt: "2026-12-17T09:00:00Z",
    ruleVersion: "space-replay/1",
    frame: "host-internal-ft",
    region: {
      hostDocumentKey: DOC,
      fence: FENCE,
      revision: REVISION,
      reach,
      rules: {
        sources: ["Host", "RevitLink"],
        categories: [],
        kinds: ["Solid", "Mesh"],
        layers: [],
        exclusions: [],
        scope: reach,
        reach: [],
        representation: "native-mesh",
        acquisitionRequested: true,
      },
      omissions: [],
      sources,
    },
    coverage: meta.evidence.coverage,
    sources: sources.map((s: any, i: number) => ({
      sourceIndex: i,
      kind: i === 0 ? "Host" : "RevitLink",
      placement: s.placement,
      documentKey: s.documentKey,
      elements: placed(i),
    })),
    chunks: [],
  };
  return {
    doc: DOC,
    revision: REVISION,
    snapshot,
    chunks: [],
    scene,
    subject: `UniqueId:${RV7.handle.uniqueId}`,
  };
}

/** Three host solids, geometry kept: a duct (the subject), a beam 1 ft above it, a pipe 7 ft away. */
function worldSeed(): Seed {
  const DOC = "doc-j5-world";
  const REVISION = 3;
  const boxes: Record<string, Aabb> = {
    "duct-a": { minX: 0, minY: 0, minZ: 0, maxX: 12, maxY: 1, maxZ: 1 },
    "beam-b": { minX: 5, minY: -3, minZ: 2, maxX: 6, maxY: 4, maxZ: 3 },
    "pipe-c": { minX: 0, minY: 8, minZ: 0, maxX: 12, maxY: 8.5, maxZ: 0.5 },
  };
  const category = { "duct-a": "Ducts", "beam-b": "Structural Framing", "pipe-c": "Pipes" };
  const encoded = Object.entries(boxes).map(([uniqueId, box], i) => ({
    uniqueId,
    ...encodeSolidBoxChunk({
      docKey: DOC,
      elementId: 100 + i,
      uniqueId,
      category: category[uniqueId as keyof typeof category],
      box,
    }),
  }));
  const reach: Aabb = { minX: -10, minY: -10, minZ: -5, maxX: 25, maxY: 20, maxZ: 10 };
  const source = {
    placement: { hostDocumentKey: DOC },
    documentKey: DOC,
    revision: {
      kind: "observed",
      changeRevision: REVISION,
      version: "v1",
      opening: FENCE,
      basis: basisOf(DOC, REVISION),
    },
    toHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    availability: "loaded",
    openWorksets: "",
  };
  const snapshot = {
    schemaVersion: 1,
    observationId: "producer",
    observedAt: "2026-12-17T09:00:00Z",
    ruleVersion: "space-replay/1",
    frame: "host-internal-ft",
    region: {
      hostDocumentKey: DOC,
      fence: FENCE,
      revision: REVISION,
      reach,
      rules: {
        sources: ["Host", "RevitLink"],
        categories: [],
        kinds: ["Solid", "Mesh"],
        layers: [],
        exclusions: [],
        scope: reach,
        reach: [boxCorners(reach)],
        representation: "native-mesh",
        acquisitionRequested: true,
      },
      omissions: [],
      sources: [source],
    },
    coverage: [],
    sources: [
      {
        sourceIndex: 0,
        kind: "Host",
        placement: source.placement,
        documentKey: DOC,
        elements: encoded.map((e, i) => ({
          elementId: 100 + i,
          subjectUniqueId: e.uniqueId,
          chunkSha256: e.ref.sha256,
          outcome: "acquired",
          reason: "none",
        })),
      },
    ],
    chunks: encoded.map((e) => e.ref),
  };
  return {
    doc: DOC,
    revision: REVISION,
    snapshot,
    chunks: encoded.map((e) => e.chunk.bytes),
    scene: null,
    subject: "UniqueId:duct-a",
    boxes,
  };
}

const seed = arg === "--world" ? worldSeed() : chaddsSeed(arg);
const config = resolveDesktopHostConfig();
// No Revit session: the roster is complete and empty, and nothing may be exchanged.
const noRevit = Layer.succeed(
  RevitTransport,
  RevitTransport.of({
    roster: Stream.make({ sessions: [], complete: true as const }),
    events: () => Stream.never,
    exchange: () => Effect.die("the J5 seed talks to no Revit"),
  }),
);
const token = randomUUID().replaceAll("-", "");
const folder = join(config.rootPath, "cache", "space-staging", token);
mkdirSync(join(folder, "chunks"), { recursive: true });
const file = (name: string, bytes: Uint8Array) => {
  writeFileSync(join(folder, name), bytes);
  return { sha256: sha(bytes), byteLength: bytes.byteLength };
};
const snapshotBytes = new TextEncoder().encode(
  JSON.stringify({ ...seed.snapshot, observationId: token }),
);
const id = seed.scene && sha(seed.scene);
const answer = {
  evidence: {
    documentKey: seed.doc,
    ...(seed.scene && {
      artifact: { id, url: `/pe/space/scenes/${id}/artifact`, bytes: seed.scene.byteLength },
    }),
    staging: {
      token,
      snapshot: file("snapshot.json", snapshotBytes),
      chunks: seed.chunks.map((c) => file(join("chunks", `${sha(c)}.pesg`), c)),
      ...(seed.scene && { scene: file("scene.psc1", seed.scene) }),
    },
  },
};
try {
  // effect-edge: process-main
  const ingested = (await Effect.runPromise(
    Effect.scoped(
      ingestSpaceStaging(answer).pipe(
        Effect.provide(desktopHostLayer(config, { ports: { revitTransportLayer: noRevit } })),
      ),
    ),
  )) as { evidence: { observationId: string | null } };
  const observationId = ingested.evidence.observationId;
  if (!observationId) throw Error("The host published no observation");
  process.stdout.write(
    `${JSON.stringify({
      observationId,
      scene: id,
      basis: basisOf(seed.doc, seed.revision),
      subject: seed.subject,
      ...(seed.boxes && { document: seed.doc, boxes: seed.boxes }),
    })}\n`,
  );
} finally {
  closeSharedPeDb(desktopPeDbPath(config));
}
