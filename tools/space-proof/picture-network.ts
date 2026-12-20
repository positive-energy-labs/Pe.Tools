import { createHash } from "node:crypto";
import type { BrowserPage } from "../../ts/packages/browser/src/index.ts";
import { scopeOf } from "../../ts/products/ducts/domain/src/system-scope.ts";

type Call = {
  requestId: string; method: string; url: string; startMs: number; endMs?: number;
  body: string; signature: string; duplicateOf?: string; document?: string; operation?: string;
  system?: string; mode?: string; radius?: number; artifact?: string; members?: number;
  status?: number; mime?: string; bytes?: number; encodedBytes?: number; error?: string;
  response?: string; headers?: Record<string, string>;
  /** A scene artifact's own `sources[]` and `evidence.sources` (PSC1 metadata): which placements
   * the picture read, so a receipt shows the links it covered, not only the census. */
  sources?: unknown; evidenceSources?: unknown;
  /** PICTURE_PHASES=1 only: the scene body's `scene.work` (native ms, holds, phase ms; SceneContracts.cs SceneWork) and
   * CDP's own clocks (`wallTime` epoch s; `sent`/`received`/`finished` monotonic s; `timing` per Network.ResourceTiming). */
  work?: unknown;
  cdp?: { wallTime?: number; sent?: number; received?: number; finished?: number; timing?: Record<string, number>; nativeRequestId?: string };
};
type Wire = {
  requestId: string; type?: string;
  request?: { method: string; url: string; postData?: string; headers: Record<string, string> };
  response?: { status: number; mimeType: string; headers?: Record<string, string>; timing?: Record<string, number> }; errorText?: string;
  dataLength?: number; encodedDataLength?: number; timestamp?: number; wallTime?: number;
  eventName?: string; eventId?: string; data?: string;
};
/** One server-sent event the page received (Network.eventSourceMessageReceived): the feed's `fact`, `gap` and `ping`
 * events, so a receipt shows what arrived on an open stream (crusade D1-ABORT: which event made the page re-read).
 * `t` is CDP's monotonic seconds, the same clock as a call's `cdp.sent`/`finished`; `afterCall` is calls.length then, so a
 * step's slice also holds events that arrived after the previous step's last request (read `t` against the calls). */
type StreamEvent = { requestId: string; event: string; id?: string; data: string; t?: number; ms: number; afterCall: number };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const scene = "revit.detail.space-scene";
const sceneQuery = "space.query";
const network = "ducts.network";

/** A picked readout's identity (scene/readout.tsx, ducts screen/picture.tsx): the element it names
 * (`data-pe-loss`) or the subject and its members (`data-picture-subject`, `data-picture-members`). */
export type Readout = { text: string; loss: string | null; subject: string | null; members: string | null };
/** The element ids a hit carries: `data-revit-ids` ("1,2") or `data-revit-refs` (JSON refs). */
export function hitIds(hit: string): number[] {
  if (!hit) return [];
  if (/^\d+(,\d+)*$/.test(hit)) return hit.split(",").map(Number);
  const refs: unknown = JSON.parse(hit);
  return Array.isArray(refs) ? refs.flatMap((r: { elementId?: unknown }) => typeof r?.elementId === "number" ? [r.elementId] : []) : [];
}
/** Null when the readout names what was clicked; else why not. A NaN anywhere is a misread pick. */
export function pickedIdentity(readout: Readout | null, hit: readonly number[], issue?: string | null): string | null {
  if (!readout) return "no selection readout";
  if (/\bNaN\b/.test([readout.text, readout.loss, readout.members].join(" "))) return `readout reads NaN: ${readout.text.slice(0, 160)}`;
  const named = readout.loss != null ? [Number(readout.loss)] : readout.members?.split(",").filter(Boolean).map(Number) ?? [];
  if (!named.length) return `readout names no element: ${readout.text.slice(0, 160)}`;
  if (issue) {
    return readout.subject === issue || readout.subject === `issue:${issue}` ? null
      : `readout names subject ${readout.subject ?? "none"}, not the clicked issue ${issue}`;
  }
  return named.some(id => hit.includes(id)) ? null
    : `readout names ${readout.subject ?? "element"} [${named.slice(0, 8).join(",")}], not the clicked hit [${hit.join(",")}]`;
}

// PSC1: "PSC1", u32 metadata length, metadata JSON (scene/psc1.ts). Read the header only.
async function psc1Metadata(url: string, headers: Record<string, string>) {
  const response = await fetch(url, { headers, cache: "no-store" });
  if (!response.ok || !response.body) throw Error(`artifact header HTTP ${response.status}`);
  const reader = response.body.getReader();
  let bytes = new Uint8Array(0);
  try {
    while (true) {
      const length = bytes.length >= 8 ? new DataView(bytes.buffer).getUint32(4, true) : Infinity;
      if (bytes.length >= 8 + length) return JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + length)));
      const { done, value } = await reader.read();
      if (done) throw Error("truncated artifact metadata");
      const next = new Uint8Array(bytes.length + value.length);
      next.set(bytes); next.set(value, bytes.length); bytes = next;
    }
  } finally { await reader.cancel().catch(() => {}); }
}

// use-read.ts:135-159, host-read.ts:64-77, host/client.ts:32-49, scene/scene-source.ts (`fetchScene`,
// `Source.resolve`). Record all HTTP, including streams and boot failures. Only picture work
// gates quiescence. A long-lived feed is reported in flight, never awaited.
export function record(page: BrowserPage, target: string, phases = false) {
  const calls: Call[] = [];
  const streamEvents: StreamEvent[] = [];
  const active = new Map<string, Call>();
  const ids = new Map<Call, ReadonlySet<number>>();
  const uids = new Map<Call, ReadonlySet<string>>();
  const inspecting = new Set<Call>();
  // Each artifact's element rows, kept out of the receipt: a pick records only its own subject's row.
  const rows = new Map<Call, { handle: { elementId: number; uniqueId?: string; linkInstanceId?: number | null }; focus?: boolean; [k: string]: unknown }[]>();
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  async function inspect(c: Call) {
    inspecting.add(c);
    try {
      if (c.operation === "artifact") {
        const meta = await psc1Metadata(c.url, c.headers ?? {});
        rows.set(c, meta.elements ?? []);
        c.sources = (meta.sources ?? []).map((s: Record<string, unknown>) => ({ placement: s.placement, documentKey: s.documentKey,
          linkInstanceId: s.linkInstanceId, state: s.state, name: s.name }));
        c.evidenceSources = (meta.evidence?.sources ?? []).map((o: Record<string, unknown>) => ({ placement: o.placement,
          documentKey: o.documentKey, revision: o.revision, availability: o.availability }));
        return;
      }
      const { body, base64Encoded } = await page.send("Network.getResponseBody", { requestId: c.requestId });
      const result = JSON.parse(base64Encoded ? Buffer.from(body, "base64").toString() : body);
      if (c.operation === scene) {
        const s = result.scene;
        if (s?.hostDocumentKey !== target || !(s.focusElements > 0) || !/^[a-f0-9]{64}$/.test(result.id))
          throw Error("wrong document or empty scene");
        c.artifact = result.id;
        c.response = JSON.stringify({ elements: s.elements, focus: s.focusElements, completeness: s.completeness });
        if (phases) c.work = s.work;
      } else if (c.operation === sceneQuery) {
        if (result.status === "gap" &&
            (result.gap?.kind === "missing-observation" || result.gap?.kind === "outside-reach")) {
          c.response = JSON.stringify({ status: "gap", gap: result.gap.kind });
          return;
        }
        const a = result.answer?.artifact;
        const s = a?.scene;
        if (result.status !== "answered" || result.kind !== "scene" ||
            s?.hostDocumentKey !== target || !(s.focusElements > 0) || !/^[a-f0-9]{64}$/.test(a?.id))
          throw Error(`wrong document, gap, or empty scene (${result.status ?? "unknown"})`);
        c.artifact = a.id;
        c.response = JSON.stringify({ elements: s.elements, focus: s.focusElements, completeness: s.completeness });
      } else {
        const snapshot = c.operation === network ? result.value : result.value?.network;
        if (result.ranOn?.kind !== "live" || !snapshot?.systemReads?.completed?.length ||
            snapshot.systemReads.missing.length || !snapshot.systems.some((s: { name: string }) => s.name === c.system))
          throw Error("missing live system coverage");
        const members = new Set([...(scopeOf(snapshot, [c.system!])?.members ?? [])].filter(id => id > 0));
        if (!members.size) throw Error("empty system");
        ids.set(c, members);
        c.members = members.size;
        c.response = JSON.stringify({ version: snapshot.sourceVersion, coverage: snapshot.systemReads });
      }
    } catch (error) {
      c.error = String(error);
    } finally { inspecting.delete(c); }
  }
  const stop = page.subscribe(({ method, params }) => {
    const p = params as Wire;
    const { requestId, request: r } = p;
    if (method === "Network.eventSourceMessageReceived") {
      streamEvents.push({ requestId, event: p.eventName ?? "message", ...(p.eventId ? { id: p.eventId } : {}),
        data: (p.data ?? "").slice(0, 2000), t: p.timestamp, ms: elapsed(), afterCall: calls.length });
      return;
    }
    if (method === "Network.requestWillBeSent" && r && /^https?:/.test(r.url)) {
      const previous = active.get(requestId);
      if (previous) Object.assign(previous, { endMs: elapsed() });
      const body = r.postData ?? "";
      const signature = hash(JSON.stringify([r.method, r.url, body]));
      const c: Call = { requestId, method: r.method, url: r.url, startMs: elapsed(), signature,
        duplicateOf: calls.find(other => other.signature === signature)?.requestId, body: body.slice(0, 500) };
      if (phases) c.cdp = { wallTime: p.wallTime, sent: p.timestamp };
      active.set(requestId, c);
      calls.push(c);
      const path = new URL(r.url).pathname;
      if (path.endsWith("/artifact") && path.includes("/space/scenes/")) {
        c.operation = "artifact";
        c.headers = r.headers;
      }
      if (!body || !/\/(call|reads\/value)$/.test(path)) return;
      try {
        const data = JSON.parse(body);
        c.operation = data.read ?? data.key;
        if (data.key === scene) {
          const key = Object.entries(r.headers).find(([k]) => k.toLowerCase() === "x-pe-document-key");
          c.document = decodeURIComponent(key?.[1] ?? "");
          c.mode = data.request.contextRepresentation;
          c.radius = data.request.contextPaddingFt;
          ids.set(c, new Set<number>(data.request.elementIds));
        } else if (data.key === sceneQuery && data.request?.question?.kind === "scene") {
          const q = data.request.question.scene;
          c.document = data.request.documentKey;
          c.mode = q?.contextRepresentation;
          c.radius = q?.contextPaddingFt;
          uids.set(c, new Set<string>(
            (q?.focus ?? [])
              .map((f: { subjectUniqueId?: unknown }) => f?.subjectUniqueId)
              .filter((u: unknown): u is string => typeof u === "string" && u.length > 0),
          ));
        } else if (data.read?.startsWith("ducts.")) {
          c.document = data.args.target;
          if (data.args.system?.length === 1) c.system = data.args.system[0];
        }
      } catch (error) { c.error = String(error); }
      return;
    }
    const c = active.get(requestId);
    if (!c) return;
    if (method === "Network.responseReceived" && p.response) {
      c.status = p.response.status;
      c.mime = p.response.mimeType;
      if (c.cdp) {
        const { requestTime, sendStart, sendEnd, receiveHeadersStart, receiveHeadersEnd } = p.response.timing ?? {};
        c.cdp.received = p.timestamp;
        c.cdp.timing = p.response.timing && { requestTime, sendStart, sendEnd, receiveHeadersStart, receiveHeadersEnd } as Record<string, number>;
        c.cdp.nativeRequestId = Object.entries(p.response.headers ?? {}).find(([k]) => k.toLowerCase() === "x-pe-native-request-id")?.[1];
      }
    }
    if (method === "Network.dataReceived") c.bytes = (c.bytes ?? 0) + (p.dataLength ?? 0);
    if (method !== "Network.loadingFinished" && method !== "Network.loadingFailed") return;
    active.delete(requestId);
    c.endMs = elapsed();
    if (c.cdp) c.cdp.finished = p.timestamp;
    c.encodedBytes = p.encodedDataLength;
    if (method === "Network.loadingFailed" || !(c.status && c.status >= 200 && c.status < 300) || (c.status !== 204 && !c.bytes))
      c.error = p.errorText || `HTTP ${c.status}, ${c.bytes ?? 0} bytes`;
    else if (c.operation === "artifact" || c.document === target && (c.operation === scene ||
      (c.operation === sceneQuery && c.mode != null) ||
      (c.system && (c.operation === network || c.operation === "ducts.pricing")))) void inspect(c);
  });
  const pictureCall = (c: Call) => c.operation === "artifact" || c.operation === scene ||
    (c.operation === sceneQuery && c.mode != null) ||
    c.operation?.startsWith("ducts.") || /\/(?:captures|ducts|space-scenes)(?:\/|$)/.test(new URL(c.url).pathname);
  const pending = () => [...active.values(), ...inspecting].filter(pictureCall);
  function proof(system: string, mode: string, radius: number) {
    const scoped = calls.filter(c => c.document === target && c.system === system);
    const net = scoped.findLast(c => c.operation === network);
    const price = scoped.findLast(c => c.operation === "ducts.pricing");
    const members = net && ids.get(net);
    const blobOf = (c: Call) => c.artifact && calls.findLast(b => b.operation === "artifact" &&
      new URL(b.url).pathname.endsWith(`/space/scenes/${c.artifact}/artifact`));
    const matchesScene = (c: Call) => {
      if (!members || c.document !== target || c.mode !== mode || c.radius !== radius || !c.artifact || c.error) return false;
      const b = blobOf(c);
      if (!b) return false;
      if (c.operation === scene) return members.isSubsetOf(ids.get(c)!);
      if (c.operation === sceneQuery) {
        const reqUids = uids.get(c);
        const blobRows = rows.get(b);
        if (!reqUids?.size || !blobRows) return false;
        const hostFocus = blobRows.filter(r => r.focus === true && r.handle?.linkInstanceId == null);
        const focusIds = new Set(hostFocus.map(r => r.handle.elementId));
        const focusUids = new Set(hostFocus.map(r => r.handle.uniqueId).filter((u): u is string => typeof u === "string" && u.length > 0));
        return members.isSubsetOf(focusIds) && reqUids.isSubsetOf(focusUids);
      }
      return false;
    };
    const capture = members && calls.findLast(matchesScene);
    const blob = capture && blobOf(capture);
    const evidence = [net, price, capture, blob || undefined];
    return { ready: !pending().length && evidence.every(c => c?.endMs != null && !c.error),
      requests: evidence.map(c => c?.requestId ?? null), errors: evidence.map(c => c?.error).filter(Boolean),
      pending: pending().map(c => c.requestId) };
  }
  function slice(from: number) {
    const requests = calls.slice(from);
    const duplicates = requests.filter(c => c.duplicateOf).map(c => c.requestId);
    const picture = requests.filter(pictureCall);
    // A repeat is one of three things, never one count: a native scene recapture (a completed scene
    // call repeating an earlier request), an aborted call, or a Ducts re-read (checkpoint-j1 §1).
    const idsOf = (keep: (c: Call) => boolean) => picture.filter(keep).map(c => c.requestId);
    const failed = (c: Call) => !!c.error;
    const nativeCaptures = idsOf(c => c.operation === scene && !failed(c));
    const sceneQueries = idsOf(c => c.operation === sceneQuery && c.mode != null && !failed(c));
    const sceneRecaptures = idsOf(c => c.operation === scene && !!c.duplicateOf && !failed(c));
    const artifactRefetches = idsOf(c => c.operation === "artifact" && !!c.duplicateOf && !failed(c));
    const ductsRereads = idsOf(c => !!c.operation?.startsWith("ducts.") && !!c.duplicateOf && !failed(c));
    const aborted = idsOf(failed);
    const scenes = picture.filter(c => c.operation === "artifact" && c.sources).map(c => ({ requestId: c.requestId,
      artifact: new URL(c.url).pathname.split("/").at(-2), sources: c.sources, evidenceSources: c.evidenceSources }));
    return { count: requests.length, pictureCount: picture.length, nativeCaptures, sceneQueries, sceneRecaptures,
      artifactRefetches, ductsRereads, aborted, scenes, duplicates, inFlight: [...active.keys()], requests,
      streamEvents: streamEvents.filter(e => e.afterCall >= from) };
  }
  /** The latest artifact's rows for these host element ids: handle, representation and host-internal-ft bounds. */
  function subject(hit: readonly number[]) {
    const artifact = calls.findLast(c => rows.has(c));
    return (artifact ? rows.get(artifact)! : []).filter(r => hit.includes(r.handle.elementId) && r.handle.linkInstanceId == null)
      .map(r => ({ artifact: new URL(artifact!.url).pathname.split("/").at(-2), handle: r.handle,
        representation: r.representation, focus: r.focus, bounds: r.bounds }));
  }
  return { calls, proof, slice, subject, stop, elapsed };
}
