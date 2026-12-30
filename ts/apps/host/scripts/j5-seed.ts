import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RevitTransport } from "@pe/host-core";
import { ingestSpaceStaging } from "@pe/host-core/space";
import { encodeSolidBoxChunk, type Aabb } from "../tests/space-fixtures.ts";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Effect, Layer, Stream } from "effect";
import { desktopHostLayer } from "../src/compose.ts";
import { desktopPeDbPath, resolveDesktopHostConfig } from "../src/desktop-config.ts";

if (!process.env.PE_HOST_RUNTIME_ROOT)
  throw Error("usage: PE_HOST_RUNTIME_ROOT=<state> j5-seed.ts");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const FENCE = { incarnationId: "inc-j5", openId: "open-j5", keyEpoch: 1 };
const basisOf = (key: string, revision: number) => ({ key, source: key, fence: FENCE, revision });
function worldSeed() {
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
  const reach: Aabb = { minX: -15, minY: -15, minZ: -15, maxX: 30, maxY: 20, maxZ: 15 };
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
    basis: {
      hostDocumentKey: DOC,
      fence: FENCE,
      revision: REVISION,
      sources: [source],
    },
    searches: [
      {
        boxes: [reach],
        detail: "mesh",
        rules: {
          sources: ["Host", "RevitLink"],
          categories: [],
          kinds: ["Solid", "Mesh"],
          layers: [],
          exclusions: [],
          acquisitionRequested: true,
        },
        omissions: [],
      },
    ],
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
    subject: "UniqueId:duct-a",
  };
}

const seed = worldSeed();
const config = resolveDesktopHostConfig();
const noRevit = Layer.succeed(
  RevitTransport,
  RevitTransport.of({
    roster: Stream.make({ sessions: [], complete: true as const }),
    events: () => Stream.never,
    invokeOp: () => Effect.die("the J5 seed talks to no Revit"),
    getOp: () => Effect.die("the J5 seed talks to no Revit"),
    cancelOp: () => Effect.die("the J5 seed talks to no Revit"),
    listDocs: () => Effect.die("the J5 seed talks to no Revit"),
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
const answer = {
  evidence: {
    documentKey: seed.doc,
    staging: {
      token,
      snapshot: file("snapshot.json", snapshotBytes),
      chunks: seed.chunks.map((c) => file(join("chunks", `${sha(c)}.pesg`), c)),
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
      basis: basisOf(seed.doc, seed.revision),
      subject: seed.subject,
    })}\n`,
  );
} finally {
  closeSharedPeDb(desktopPeDbPath(config));
}
