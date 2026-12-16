import { createHash } from "node:crypto";
import type { BrowserPage } from "../../ts/packages/browser/src/index.ts";
import { scopeOf } from "../../ts/products/ducts/domain/src/system-scope.ts";

type Call = {
  requestId: string; method: string; url: string; startMs: number; endMs?: number;
  body: string; signature: string; duplicateOf?: string; document?: string; operation?: string;
  system?: string; mode?: string; radius?: number; artifact?: string; members?: number;
  status?: number; mime?: string; bytes?: number; encodedBytes?: number; error?: string;
  response?: string;
};
type Wire = {
  requestId: string; type?: string;
  request?: { method: string; url: string; postData?: string; headers: Record<string, string> };
  response?: { status: number; mimeType: string }; errorText?: string;
  dataLength?: number; encodedDataLength?: number;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const scene = "revit.detail.space-scene";
const network = "ducts.network";

// use-read.ts:135-159, host-read.ts:64-77, host/client.ts:32-49, scene/scene-data.ts:110-123,
// scene/artifact.ts:7. Record all HTTP, including streams and boot failures. Only picture work
// gates quiescence. A long-lived feed is reported in flight, never awaited.
export function record(page: BrowserPage, target: string) {
  const calls: Call[] = [];
  const active = new Map<string, Call>();
  const ids = new Map<Call, ReadonlySet<number>>();
  const inspecting = new Set<Call>();
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  async function inspect(c: Call) {
    inspecting.add(c);
    try {
      const { body, base64Encoded } = await page.send("Network.getResponseBody", { requestId: c.requestId });
      const result = JSON.parse(base64Encoded ? Buffer.from(body, "base64").toString() : body);
      if (c.operation === scene) {
        const s = result.scene;
        if (s?.hostDocumentKey !== target || !(s.focusElements > 0) || !/^[a-f0-9]{64}$/.test(result.id))
          throw Error("wrong document or empty scene");
        c.artifact = result.id;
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
    if (method === "Network.requestWillBeSent" && r && /^https?:/.test(r.url)) {
      const previous = active.get(requestId);
      if (previous) Object.assign(previous, { endMs: elapsed(), error: "redirect" });
      const body = r.postData ?? "";
      const signature = hash(JSON.stringify([r.method, r.url, body]));
      const c: Call = { requestId, method: r.method, url: r.url, startMs: elapsed(), signature,
        duplicateOf: calls.find(other => other.signature === signature)?.requestId, body: body.slice(0, 500) };
      active.set(requestId, c);
      calls.push(c);
      const path = new URL(r.url).pathname;
      if (path.endsWith("/artifact") && path.includes("/space/scenes/")) c.operation = "artifact";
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
    }
    if (method === "Network.dataReceived") c.bytes = (c.bytes ?? 0) + (p.dataLength ?? 0);
    if (method !== "Network.loadingFinished" && method !== "Network.loadingFailed") return;
    active.delete(requestId);
    c.endMs = elapsed();
    c.encodedBytes = p.encodedDataLength;
    if (method === "Network.loadingFailed" || !(c.status && c.status >= 200 && c.status < 300) || !c.bytes)
      c.error = p.errorText || `HTTP ${c.status}, ${c.bytes ?? 0} bytes`;
    else if (c.document === target && (c.operation === scene ||
      (c.system && (c.operation === network || c.operation === "ducts.pricing")))) void inspect(c);
  });
  const pictureCall = (c: Call) => c.operation === "artifact" || c.operation === scene ||
    c.operation?.startsWith("ducts.") || /\/(?:captures|ducts|space-scenes)(?:\/|$)/.test(new URL(c.url).pathname);
  const pending = () => [...active.values(), ...inspecting].filter(pictureCall);
  function proof(system: string, mode: string, radius: number) {
    const scoped = calls.filter(c => c.document === target && c.system === system);
    const net = scoped.findLast(c => c.operation === network);
    const price = scoped.findLast(c => c.operation === "ducts.pricing");
    const members = net && ids.get(net);
    const capture = members && calls.findLast(c => c.document === target && c.mode === mode &&
      c.radius === radius && members.isSubsetOf(ids.get(c)!));
    const blob = capture?.artifact && calls.findLast(c => new URL(c.url).pathname.endsWith(`/space/scenes/${capture.artifact}/artifact`));
    const evidence = [net, price, capture, blob || undefined];
    return { ready: !pending().length && evidence.every(c => c?.endMs != null && !c.error),
      requests: evidence.map(c => c?.requestId ?? null), errors: evidence.map(c => c?.error).filter(Boolean),
      pending: pending().map(c => c.requestId) };
  }
  function slice(from: number) {
    const requests = calls.slice(from);
    const duplicates = requests.filter(c => c.duplicateOf).map(c => c.requestId);
    const picture = requests.filter(pictureCall);
    const recaptures = picture.filter(c => c.duplicateOf).map(c => c.requestId);
    return { count: requests.length, pictureCount: picture.length, recaptures, duplicates, inFlight: [...active.keys()], requests };
  }
  return { calls, proof, slice, stop };
}
