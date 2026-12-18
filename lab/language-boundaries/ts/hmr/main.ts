// The browser view of Boundary 1 (and the relay client for 2 and 3). Self-accepting, so a rules.ts save re-runs this
// module through Vite HMR without a page reload; the edit-cycle probe times save -> #out text.
import { RULES } from "../rules.ts";
import { elementsOf, rawNearOf, run } from "../kernel.ts";
import { runB1, runB2, runB3, type Rpc } from "../boundaries.ts";
import { buildBvh, decodePlenum, queryAll } from "../space.ts";
import { compare } from "../kernel.ts";
import { withGap } from "../rules.ts";

const fixture = await (await fetch("/lab-data/fc4.json")).json();
const r = run(elementsOf(fixture), rawNearOf(fixture.issues), 6034271, 1, RULES);
const ret = r.sides.find((s) => s.name === "return")!;
document.getElementById("out")!.textContent = `autoJoinGapIn=${r.autoJoinGapIn} return.end=${ret.end.kind} return.bounds=${JSON.stringify(ret.bounds)}`;

async function sha(b: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
}
/** PESR v1 frame built in the page; the relay pipes it to the persistent C# engine verbatim. */
const rpc: Rpc = async (request, chunk) => {
  const t0 = performance.now();
  const json = new TextEncoder().encode(JSON.stringify(request));
  const serializeMs = performance.now() - t0;
  const n = 12 + json.length + 4 + (chunk ? 4 + 64 + 4 + chunk.bytes.length : 0);
  const f = new Uint8Array(n), v = new DataView(f.buffer);
  f.set([80, 69, 83, 82]); v.setUint32(4, 1, true); v.setUint32(8, json.length, true); f.set(json, 12);
  let o = 12 + json.length; v.setUint32(o, chunk ? 1 : 0, true); o += 4;
  if (chunk) { v.setUint32(o, 64, true); o += 4; f.set(new TextEncoder().encode(chunk.sha), o); o += 64; v.setUint32(o, chunk.bytes.length, true); o += 4; f.set(chunk.bytes, o); }
  const res = await fetch("/rpc", { method: "POST", body: f });
  const text = await res.text();
  const p0 = performance.now();
  const body = JSON.parse(text);
  return { body, crossing: { op: (request as any).op, requestBytes: n - (chunk?.bytes.length ?? 0), chunkBytes: chunk?.bytes.length ?? 0, responseBytes: text.length,
    serializeMs, parseMs: performance.now() - p0, wallMs: performance.now() - t0, engineMs: body.ms } };
};

(globalThis as any).lab = {
  async bench(n: number) {
    const bytes = new Uint8Array(await (await fetch("/lab-data/plenum-sa7.bin")).arrayBuffer());
    const plenum = { sha: await sha(bytes), bytes };
    const time = async (f: () => Promise<any>) => { const xs: number[] = []; let last: any; for (let i = 0; i < n + 3; i++) { const t0 = performance.now(); last = await f(); if (i >= 3) xs.push(performance.now() - t0); } return { xs, last }; };
    await runB2(fixture, plenum, rpc, "bw2"); await runB3(fixture, plenum, rpc, undefined, "bw3");
    const b1 = await time(() => runB1(fixture, bytes));
    const p = decodePlenum(bytes), bvh = buildBvh(p.tris);
    const b1c = await time(async () => { const byId = elementsOf(fixture), near = rawNearOf(fixture.issues); const rs = [3, 4].map((g) => run(byId, near, 6034271, 1, withGap(g))); compare(rs[0]!, rs[1]!); return queryAll(p, bvh); });
    const b2 = await time(() => runB2(fixture, null, rpc, "bw2"));
    const b2mesh = await time(() => runB2(fixture, plenum, rpc, null));
    const b3 = await time(() => runB3(fixture, null, rpc, undefined, "bw3"));
    return { b1: b1.xs, b1cached: b1c.xs, b2cached: b2.xs, b2meshEachCall: b2mesh.xs, b3cached: b3.xs,
      digests: [b1.last.space.digest, b2.last.space.digest, b3.last.space.digest], diffs: [b1.last.ducts.diff, b2.last.ducts.diff, b3.last.ducts.diff],
      crossings: { b2: b2.last.crossings, b3: b3.last.crossings, b2mesh: b2mesh.last.crossings } };
  },
};
if (import.meta.hot) import.meta.hot.accept();
