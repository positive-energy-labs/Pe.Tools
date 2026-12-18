// Cross-domain counterexample: does the Fans Pod shape hold for Space routing?
//   ts/node_modules/.bin/jiti labs/raze-20261219/cross-domain/space-probe.ts <out.json>
// Needs the real runner: `dotnet build dotnet/Pe.Space.Runner -c Release` (Linux works; USERPROFILE=$HOME).
//
// The Fans Pod shape is: capture -> ONE importable engine (same bytes in Node, Chromium, agent shell)
// -> result + editable proposal -> native handoff guarded by per-target fingerprints of the elements
// the proposal touches. Each probe below tests one leg of that shape against Space, with the real
// Pe.Space.Runner process and real PESG geometry chunks (rotated + reflected link placements).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { encodeSpaceReplayFrame } from "../../../ts/apps/host/src/local/space-runner.ts";
import {
  RUNNER_BINARY,
  IDENTITY,
  ROTATED_LINK,
  REFLECTED_LINK,
  boxCorners,
  encodeSolidBoxChunk,
  type Aabb,
} from "../../../ts/apps/host/tests/space-fixtures.ts";

const here = dirname(fileURLToPath(import.meta.url));
// The host's own Effect instance, so runSync drives the encoder it returns.
const { Effect } = createRequire(join(here, "../../../ts/apps/host/package.json"))("effect") as typeof import("effect");
const out = resolve(process.argv[2] ?? join(here, "space-probe.json"));
const OPEN_FENCE = { incarnationId: "inc-1", openId: "open-1", epoch: 0 };
const HOST = { hostDocumentKey: "host-doc", linkUniqueId: null };
const obs = (placement: object, documentKey: string, toHost: number[], revision: number, source: string) => ({
  placement,
  documentKey,
  revision: { kind: "observed", changeRevision: revision, version: `${documentKey}-v${revision}`, reason: null, opening: OPEN_FENCE, basis: { key: documentKey, source, fence: OPEN_FENCE, revision } },
  toHost,
  availability: "loaded",
  openWorksets: "",
});
const ROUTE = {
  corridor: [0, 0, 0.5, 32, 20, 11.5],
  from: { point: [2, 10, 6], direction: [1, 0, 0], leadFt: 1 },
  to: { point: [30, 10, 6], direction: [-1, 0, 0], leadFt: 1 },
  widthFt: 1, heightFt: 1, clearanceFt: 0.167, cellFt: 0.25, maxOptions: 1,
};

type Chunk = ReturnType<typeof encodeSolidBoxChunk>;
/** One Space capture: host elements + one linked beam placed twice (rotated, reflected), as the runner test does. */
function snapshot(id: string, hostRevision: number, hostBoxes: Chunk[], beam: Chunk, reach: Aabb) {
  const linkA = obs({ hostDocumentKey: "host-doc", linkUniqueId: "inst-rotated" }, "link-doc", ROTATED_LINK, 5, "link");
  const linkB = obs({ hostDocumentKey: "host-doc", linkUniqueId: "inst-reflected" }, "link-doc", REFLECTED_LINK, 5, "link");
  const el = (c: Chunk, elementId: number, uid: string) => ({ elementId, subjectUniqueId: uid, chunkSha256: c.ref.sha256, outcome: "acquired", reason: "none" });
  return {
    schemaVersion: 1, observationId: id, observedAt: "2026-12-19T00:00:00Z", ruleVersion: "space-replay/1", frame: "host-internal-ft",
    region: {
      hostDocumentKey: "host-doc", fence: OPEN_FENCE, revision: hostRevision, reach,
      rules: { sources: ["Host", "RevitLink"], categories: [], kinds: ["Solid", "Mesh"], layers: [], exclusions: [], scope: reach, reach: [boxCorners(reach)], representation: "native-mesh", acquisitionRequested: true },
      omissions: [], sources: [obs(HOST, "host-doc", IDENTITY, hostRevision, "local"), linkA, linkB],
    },
    coverage: [],
    sources: [
      { sourceIndex: 0, kind: "Host", placement: HOST, documentKey: "host-doc", elements: hostBoxes.map((c, i) => el(c, 900 + i, `host-${i}`)) },
      { sourceIndex: 1, kind: "RevitLink", placement: linkA.placement, documentKey: "link-doc", elements: [el(beam, 501, "beam-shared")] },
      { sourceIndex: 2, kind: "RevitLink", placement: linkB.placement, documentKey: "link-doc", elements: [el(beam, 501, "beam-shared")] },
    ],
    chunks: [beam.ref, ...hostBoxes.map((c) => c.ref)],
  };
}
function replay(snap: ReturnType<typeof snapshot>, chunks: Chunk[], question: object) {
  const frame = Effect.runSync(encodeSpaceReplayFrame({ schemaVersion: 1, snapshot: snap, question }, chunks.map((c) => c.chunk)));
  const t0 = performance.now();
  const r = spawnSync(RUNNER_BINARY, [], { input: frame, maxBuffer: 64 << 20 });
  const ms = performance.now() - t0;
  if (r.status !== 0) throw new Error(`runner exit ${r.status}: ${r.stderr}`);
  return { ms, body: JSON.parse(r.stdout.toString("utf8")) };
}

const reach: Aabb = { minX: 0, minY: -5, minZ: 0, maxX: 40, maxY: 25, maxZ: 14 };
const beam = encodeSolidBoxChunk({ docKey: "link-doc", elementId: 501, uniqueId: "beam-shared", category: "Structural Framing", box: { minX: 0, minY: 0, minZ: 5.5, maxX: 1, maxY: 20, maxZ: 12 } });

// P1 — the route proposal on the capture as read.
const s0 = snapshot("obs-A", 9, [], beam, reach);
const a = replay(s0, [beam], { kind: "route", route: ROUTE });
const route = a.body.route?.certified?.[0];

// P2 — partial-capture honesty: a corridor past the searched reach must be a gap, never CLEAR.
const g = replay(s0, [beam], { kind: "route", route: { ...ROUTE, corridor: [0, 0, 0.5, 41, 20, 11.5] } });

// P3 — the Fans handoff guard applied to the route proposal. Its targets are the existing elements the
// proposal edits or reads as partners; a new duct run edits NONE, so the target set is empty.
const fansTargets: number[] = []; // a placement creates elements; there is no pre-existing target to fingerprint
const fansGuardFingerprint = createHash("sha256").update(JSON.stringify(fansTargets)).digest("hex");
// A person then hand-places a host duct across the proposed route (host revision 9 -> 10).
const pts: number[][] = route?.polyline ?? route?.points ?? [];
const mid = pts.length ? pts[Math.floor(pts.length / 2)] : [16, 10, 6];
const handEdit = encodeSolidBoxChunk({ docKey: "host-doc", elementId: 900, uniqueId: "host-0", category: "Ducts", box: { minX: mid[0] - 0.5, minY: -4, minZ: mid[2] - 0.75, maxX: mid[0] + 0.5, maxY: 24, maxZ: mid[2] + 0.75 } });
const s1 = snapshot("obs-B", 10, [handEdit], beam, reach);
const b = replay(s1, [beam, handEdit], { kind: "route", route: { ...ROUTE, checkPolyline: pts.length ? pts : undefined } });
const fansGuardAfter = createHash("sha256").update(JSON.stringify(fansTargets)).digest("hex");

// P4 — engine portability: the Fans engine is an importable ES module; Space's is a .NET process.
const fansEngine = join(here, "../fans-pod/engine/engine.mjs");
const t0 = performance.now();
const { run } = await import(pathToFileURL(fansEngine).href);
const pod = join(here, "../fans-pod");
const fansResult = run({
  capture: JSON.parse(readFileSync(join(pod, "captures/chadds-fc4-extension.capture.json"), "utf8")),
  criteria: JSON.parse(readFileSync(join(pod, "criteria/firm.fork.json"), "utf8")),
  proposal: JSON.parse(readFileSync(join(pod, "proposals/fc4-return.json"), "utf8")),
});
const fansMs = performance.now() - t0;

const report = {
  lane: "real Pe.Space.Runner (Release, net8.0, Linux) over real PESG chunks; Fans engine imported in-process",
  P1_route: { status: a.body.status, certified: a.body.route?.certified?.length ?? 0, verdict: route?.verdict ?? null, lengthFt: route?.lengthFt ?? null, runnerMs: Math.round(a.ms) },
  P2_partialHonesty: { status: g.body.status, gap: g.body.gap?.kind ?? null, fits: g.body.status === "gap" && g.body.gap?.kind === "outside-reach" },
  P3_handEditGuard: {
    proposalRouteKeys: Object.keys(route ?? {}),
    checkedPolylinePoints: pts.length,
    handEditAt: mid,
    fansStyleTargets: fansTargets,
    fansGuardChanged: fansGuardFingerprint !== fansGuardAfter,
    afterHandEdit: { status: b.body.status, verdicts: (b.body.route?.advisory ?? []).map((x: { verdict: string; obstacle?: unknown }) => ({ verdict: x.verdict, obstacle: x.obstacle })), certified: b.body.route?.certified?.length ?? 0 },
    hostRevision: { captured: 9, now: 10 },
    reading: "The Fans guard (fingerprints of targeted elements) passes vacuously: a route proposal has no pre-existing target, so a hand-placed obstacle in its path is invisible to it. Space must re-verify the swept region against the current revision of the host AND every link before acting.",
  },
  P4_portability: {
    fansEngine: { kind: "ES module", bytes: statSync(fansEngine).size, inProcessMs: Math.round(fansMs), resultHash: fansResult.resultHash, browser: "imports directly (proven by tools/drive-chromium.mjs)" },
    spaceEngine: { kind: ".NET 8 process (PESR v1 framed stdin/stdout)", binaryDir: dirname(RUNNER_BINARY), coldSpawnMs: Math.round(a.ms), browser: "cannot load; needs a local process host (p3) or a WASM build" },
  },
};
writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
