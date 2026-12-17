// J5 seed (driven by tests/e2e/j5-picture.ts): one retained Chadds East Garage observation, ingested by the host's own Space ingest.
//   PE_LANE=dev PE_HOST_RUNTIME_ROOT=<state> node --import jiti/register apps/host/scripts/j5-seed.ts <scene.psc1>
// Writes a private staging folder exactly as the C# `SpaceStaging` writer leaves it (snapshot.json +
// scene.psc1 under <state>/cache/space-staging/<token>/) and hands the receipt to `ingestSpaceStaging`,
// the function the `/call` route runs on every native Space answer: the desktop core verifies the
// bytes, publishes the observation and its scene into this state's `pe.db` + CAS, and removes the
// folder (the J4 path of apps/host/tests/space-offline-query.test.ts). There is no Revit here, so the
// selection is the exact observation (`live` intent, no History point). Prints one JSON line:
// { observationId, scene, basis, subject }.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RevitTransport } from "@pe/host-core";
import { ingestSpaceStaging } from "@pe/host-core/space";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Effect, Layer, Stream } from "effect";
import { desktopHostLayer } from "../src/compose.ts";
import { desktopPeDbPath, resolveDesktopHostConfig } from "../src/desktop-config.ts";

const [scenePath] = process.argv.slice(2);
if (!scenePath || !process.env.PE_HOST_RUNTIME_ROOT)
  throw Error("usage: PE_HOST_RUNTIME_ROOT=<state> j5-seed.ts <scene.psc1>");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const scene = new Uint8Array(readFileSync(scenePath));
const metaLength = new DataView(scene.buffer, scene.byteOffset).getUint32(4, true);
const meta = JSON.parse(new TextDecoder().decode(scene.subarray(8, 8 + metaLength)));

// The scene's own host document; the opening fence is this seed's scripted session.
const DOC: string = meta.evidence.documentKey;
const FENCE = { incarnationId: "inc-j5", openId: "open-j5", keyEpoch: 1 };
const REVISION = meta.evidence.revision ?? 1;
const basisOf = (key: string, revision: number) => ({ key, source: key, fence: FENCE, revision });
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
      (e: any) => (e.handle.linkInstanceUniqueId ?? null) === sources[index].placement.linkUniqueId,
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
  JSON.stringify({ ...snapshot, observationId: token }),
);
const id = sha(scene);
const answer = {
  scene: { elements: meta.elements.length },
  evidence: {
    documentKey: DOC,
    artifact: { id, url: `/pe/space/scenes/${id}/artifact`, bytes: scene.byteLength },
    staging: {
      token,
      snapshot: file("snapshot.json", snapshotBytes),
      chunks: [],
      scene: file("scene.psc1", scene),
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
      basis: basisOf(DOC, REVISION),
      subject: `UniqueId:${RV7.handle.uniqueId}`,
    })}\n`,
  );
} finally {
  closeSharedPeDb(desktopPeDbPath(config));
}
