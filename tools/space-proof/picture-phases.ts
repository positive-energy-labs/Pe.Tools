// One phase row per picture step, read back from a picture.ts receipt (crusade row M1-a). Every phase is in ms on the
// step's own clock (0 = step start). A source the receipt lacks reads "unsplit" (no scene.work or CDP timing), "no marks"
// (run without PICTURE_PHASES=1), "reused" (the proof's request belongs to an earlier step) or "n/a".
//   node tools/space-proof/picture-phases.ts <system-pictures.json> [host.log] [--out phases.json]
// ducts: the Ducts reads that precede the scene call (from→to). scene: the scene /call span; revit: scene.work native ms
// (excludes the Revit queue wait and PSC1 encode); host: the /call time to headers minus native ms; hostLog: that call's
// host.log http.durationMs, matched by duration. fetch: the artifact GET. decode → settle follow the production marks
// (scene-cache.ts decoded; scene3d.tsx prepare-start/-ready; renderer.ts uploaded, membership, gpu-complete):
// upload = batch build + GPU upload, commit = veil, stage, paint (context lines inside), frame = first GPU fence,
// settle = the tool's settle detection after the last fence. tail = artifact end → settled, whatever the marks say.
// Normals/edges/veil inside prepare need the PICTURE_TRACE=1 trace symbolicated against the build's hidden source maps;
// this reader does not decode traces, it only names them ("trace-only, not decoded").
// geometry (owner ruling 2026-12-20: every geometry row reports the geometry read by itself): from the scene call's
// scene.work, readMs = the uncachedContext phase (the native read of context not already in the session store), native and
// context geometry calls, elements/triangles extracted, and Revit private memory change over the call (end-start and
// peak-start, GiB) over all sources; a second table splits seconds, native calls and memory by source
// (scene.work.sources, one row per placement; memoryMB sums per-element sample changes, not residency).
import { readFile, writeFile } from "node:fs/promises";

type Call = { requestId: string; operation?: string; url: string; startMs: number; endMs?: number; bytes?: number; error?: string;
  artifact?: string; work?: { nativeMilliseconds?: number; phaseMilliseconds?: Record<string, number>; nativeGeometryCalls?: number;
    contextGeometryCalls?: number; extractedElements?: number; extractedTriangles?: number;
    memory?: { startPrivateBytes: number; endPrivateBytes: number; peakPrivateBytes: number }; sources?: SourceWork[] };
  cdp?: { timing?: { sendStart?: number; receiveHeadersEnd?: number } } };
// scene.work.sources (SceneContracts.cs SceneSourceWork): the geometry read split by placement; host = no linkUniqueId.
type SourceWork = { placement: { linkUniqueId?: string | null }; milliseconds: number; nativeCalls: number; memoryBytes: number };
type Mark = { name: string; at: number; detail?: Record<string, unknown> };
type Drain = { marks: Mark[]; resources: { url: string; responseEnd: number }[] };
type Step = { name: string; ms: number; settledMs?: number; proof: { requests: (string | null)[] };
  network: { requests: Call[] }; phases?: { startedEpochMs: number; startMs: number; settle: Drain | string; trace?: string } };

const argv = process.argv.slice(2);
const outAt = argv.indexOf("--out");
const out = outAt >= 0 ? argv.splice(outAt, 2)[1] : undefined;
const [receiptPath, hostLog] = argv;
if (!receiptPath) throw Error("Expected <pictures.json> [host.log] [--out phases.json]");
const receipt: { steps: Step[] } = JSON.parse(await readFile(receiptPath, "utf8"));
// host.log `Sent HTTP response { 'http.url': ..., 'http.durationMs': N }` (ts/apps/host/src/request-log.ts), in order.
const logged = hostLog ? [...(await readFile(hostLog, "utf8")).matchAll(/Sent HTTP response \{([^}]*)\}/g)]
  .map(m => ({ url: /'http\.url': '([^']*)'/.exec(m[1]!)?.[1], ms: Number(/'http\.durationMs': (\d+)/.exec(m[1]!)?.[1]) }))
  .filter(e => e.url === "/call" && Number.isFinite(e.ms)) : null;
let logCursor = 0;
const round = (n: number) => Math.round(n);
let inferredStart = 0;
const gib = (bytes: number) => +(bytes / 2 ** 30).toFixed(2);
const geometry = (capture?: Call) => {
  const w = capture?.work;
  if (!w) return capture ? "unsplit" : "n/a";
  const m = w.memory;
  return { readMs: w.phaseMilliseconds?.uncachedContext != null ? round(w.phaseMilliseconds.uncachedContext) : "unsplit",
    nativeCalls: w.nativeGeometryCalls ?? "unsplit", contextCalls: w.contextGeometryCalls ?? "unsplit",
    elements: w.extractedElements ?? "unsplit", triangles: w.extractedTriangles ?? "unsplit",
    revitGiB: m ? gib(m.endPrivateBytes - m.startPrivateBytes) : "unsplit",
    revitPeakGiB: m ? gib(m.peakPrivateBytes - m.startPrivateBytes) : "unsplit", sources: "all sources" };
};

const rows = receipt.steps.map(st => {
  // Old receipts record no step start: infer it by summing earlier steps' `ms` (screenshot and receipt write included).
  const t0 = st.phases?.startMs ?? inferredStart;
  inferredStart += st.ms;
  const reqs = st.network.requests;
  const byId = (id: string | null) => reqs.find(c => c.requestId === id);
  const [, , captureId, blobId] = st.proof.requests;
  const capture = byId(captureId), blob = byId(blobId);
  const ducts = reqs.filter(c => c.operation?.startsWith("ducts.") && !c.error && c.endMs != null &&
    (!capture || c.startMs < capture.startMs));
  const span = (c?: Call) => c?.endMs != null ? c.endMs - c.startMs : undefined;
  const sceneMs = span(capture), native = capture?.work?.nativeMilliseconds;
  const timing = capture?.cdp?.timing;
  const ttfb = timing?.sendStart != null && timing.receiveHeadersEnd != null ? timing.receiveHeadersEnd - timing.sendStart : undefined;
  let hostLogMs: number | string = !captureId || !logged ? "n/a" : !capture ? "reused" : "unmatched";
  if (logged && sceneMs != null) {
    const i = logged.findIndex((e, j) => j >= logCursor && Math.abs(e.ms - sceneMs) <= Math.max(50, sceneMs * 0.03));
    if (i >= 0) { hostLogMs = logged[i]!.ms; logCursor = i + 1; }
  }
  // Marks are epoch ms on the page clock; the recorder clock maps to epoch through the step's recorded start.
  const drain = typeof st.phases?.settle === "object" ? st.phases.settle : null;
  const epoch0 = st.phases?.startedEpochMs;
  const blobEnd = blob?.endMs != null ? blob.endMs - t0 : undefined;
  const resource = capture?.artifact && drain?.resources.findLast(r => r.url.endsWith(`/space/scenes/${capture.artifact}/artifact`));
  const artifactEnd = resource ? resource.responseEnd - epoch0! : blobEnd;
  const marks = (drain?.marks ?? []).map(m => ({ ...m, t: m.at - epoch0! }));
  const after = (name: string, t?: number) => t == null ? undefined : marks.find(m => m.name === name && m.t >= t);
  // A reused artifact or a prepared-cache hit skips earlier marks; search later ones from the last mark seen, else step start.
  const decoded = after("scene:decoded", artifactEnd), from0 = decoded?.t ?? artifactEnd ?? 0;
  const start = after("scene:prepare-start", from0), ready = after("scene:prepare-ready", start?.t ?? from0);
  const uploaded = after("scene:uploaded", ready?.t ?? start?.t ?? from0);
  const membership = after("scene:membership", uploaded?.t), fence = after("scene:gpu-complete", membership?.t);
  const lastFence = marks.findLast(m => m.name === "scene:gpu-complete" && st.settledMs != null && m.t <= st.settledMs);
  const cache = marks.findLast(m => m.name === "scene:derived-cache" && (start == null || m.t <= start.t));
  const gap = (a?: { t: number }, b?: { t: number }) => !drain ? "no marks" : a && b ? round(b.t - a.t) : "n/a";
  const own = (v: number | undefined, unsplit = "unsplit") => !captureId ? "n/a" : !capture ? "reused" : v == null ? unsplit : round(v);
  return {
    step: st.name, clock: st.phases ? "recorded" : "inferred", settled: st.settledMs ?? "unsettled",
    ducts: ducts.length ? `${round(Math.min(...ducts.map(c => c.startMs)) - t0)}→${round(Math.max(...ducts.map(c => c.endMs!)) - t0)}` : "none",
    sceneAt: own(capture && capture.startMs - t0), scene: own(sceneMs), revit: own(native),
    host: own(ttfb != null && native != null ? ttfb - native : undefined), hostLog: hostLogMs,
    fetch: !blobId ? "n/a" : !blob ? "reused" : span(blob) ?? "n/a", MB: blob?.bytes != null ? +(blob.bytes / 1e6).toFixed(1) : "",
    decode: !drain ? "no marks" : decoded && artifactEnd != null ? round(decoded.t - artifactEnd) : "n/a",
    prepare: gap(start, ready), cache: cache ? (cache.detail?.hit ? "hit" : "miss") : "",
    upload: gap(ready, uploaded), commit: gap(uploaded, membership), frame: gap(membership, fence),
    settle: !drain ? "no marks" : lastFence && st.settledMs != null ? round(st.settledMs - lastFence.t) : "n/a",
    tail: blobEnd != null && blob && st.settledMs != null ? round(st.settledMs - blobEnd) : "n/a",
    normalsEdgesVeil: st.phases?.trace && !st.phases.trace.startsWith("trace failed") ? "trace-only, not decoded" : "n/a",
    revitPhases: capture?.work?.phaseMilliseconds,
    geometry: geometry(capture),
    bySource: capture?.work?.sources?.map(s => ({ step: st.name, source: s.placement.linkUniqueId ?? "host",
      ms: round(s.milliseconds), calls: s.nativeCalls, memoryMB: +(s.memoryBytes / 1e6).toFixed(1) })),
  };
});
console.table(rows.map(({ revitPhases: _, geometry: __, bySource: ___, ...r }) => r));
console.table(rows.map(r => ({ step: r.step, ...(typeof r.geometry === "object" ? r.geometry : { geometry: r.geometry }) })));
const sources = rows.flatMap(r => r.bySource ?? []);
if (sources.length) console.table(sources);
if (out) await writeFile(out, JSON.stringify({ receipt: receiptPath, hostLog: hostLog ?? null, rows }, null, 2));
