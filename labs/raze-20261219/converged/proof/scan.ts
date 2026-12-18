// Byte scanner for the private-canary proof. Looks through every layer a leak could hide in:
// raw bytes in four encodings, every gzip/zlib stream at any offset (inflated, then scanned again), and every
// base64 run long enough to carry an object (decoded, then scanned again). Depth-limited, deterministic.
import { readFileSync, existsSync } from "node:fs";
import { gunzipSync, inflateRawSync, inflateSync, constants } from "node:zlib";

export interface ScanHit { layer: string; encoding: string; offset: number }

function encodings(canary: string): [string, Buffer][] {
  const utf8 = Buffer.from(canary, "utf8");
  const b64 = [0, 1, 2].map((shift) => {
    // base64 of the canary at each of the three byte alignments, trimmed to the stable middle
    const s = Buffer.concat([Buffer.alloc(shift, 0x20), utf8]).toString("base64");
    return Buffer.from(s.slice(4, s.length - 4), "latin1");
  });
  return [
    ["utf8", utf8],
    ["utf16le", Buffer.from(canary, "utf16le")],
    ["hex", Buffer.from(utf8.toString("hex"), "latin1")],
    ...b64.map((b, i) => [`base64@${i}`, b] as [string, Buffer]),
  ];
}

/** Inflate a stream that may be followed by unrelated bytes (a SQLite page, a JSON line). gunzip/inflate reject
 *  trailing bytes, so fall back to raw deflate from the end of the header, which stops at the stream's end. */
function inflateAt(buf: Buffer, i: number, gz: boolean): Buffer | null {
  const opts = { finishFlush: constants.Z_SYNC_FLUSH };
  try { return gz ? gunzipSync(buf.subarray(i), opts) : inflateSync(buf.subarray(i), opts); } catch { /* trailing bytes, or not a stream */ }
  let body = i + 2;
  if (gz) {
    const flg = buf[i + 3]!;
    body = i + 10;
    if (flg & 0x04) body += 2 + buf.readUInt16LE(body); // FEXTRA
    if (flg & 0x08) body = buf.indexOf(0, body) + 1; // FNAME
    if (flg & 0x10) body = buf.indexOf(0, body) + 1; // FCOMMENT
    if (flg & 0x02) body += 2; // FHCRC
  }
  try { return inflateRawSync(buf.subarray(body), opts); } catch { return null; }
}

export function scanBuffer(buf: Buffer, canary: string, layer = "raw", depth = 0, out: ScanHit[] = [], stats = { streams: 0, b64: 0, streamsWithHit: 0 }) {
  const before = out.length;
  for (const [encoding, needle] of encodings(canary)) {
    let i = buf.indexOf(needle);
    while (i >= 0) { out.push({ layer, encoding, offset: i }); i = buf.indexOf(needle, i + 1); }
  }
  if (depth > 0 && out.length > before) stats.streamsWithHit++;
  if (depth >= 4) return { hits: out, stats };
  // gzip (1f 8b 08) and zlib (78 01/5e/9c/da) streams at any offset
  for (let i = 0; i < buf.length - 2; i++) {
    const gz = buf[i] === 0x1f && buf[i + 1] === 0x8b && buf[i + 2] === 0x08;
    const zl = buf[i] === 0x78 && [0x01, 0x5e, 0x9c, 0xda].includes(buf[i + 1]!);
    if (!gz && !zl) continue;
    const inner = inflateAt(buf, i, gz);
    if (inner && inner.length > 0) { stats.streams++; scanBuffer(inner, canary, `${layer}>${gz ? "gzip" : "zlib"}@${i}`, depth + 1, out, stats); }
  }
  // base64 runs (as JSON strings carry them)
  const text = buf.toString("latin1");
  for (const m of text.matchAll(/[A-Za-z0-9+/]{64,}={0,2}/g)) {
    const inner = Buffer.from(m[0], "base64");
    if (inner.length < 16) continue;
    stats.b64++;
    scanBuffer(inner, canary, `${layer}>b64@${m.index}`, depth + 1, out, stats);
  }
  return { hits: out, stats };
}

/** Scan a file plus its SQLite sidecars (-wal, -shm, -journal) when present. */
export function scanFiles(paths: string[], canary: string) {
  const files: { path: string; bytes: number; hits: number; streamsOpened: number; streamsWithHit: number; base64Runs: number; sample: ScanHit[] }[] = [];
  for (const p of paths.flatMap((x) => [x, `${x}-wal`, `${x}-shm`, `${x}-journal`])) {
    if (!existsSync(p)) continue;
    const buf = readFileSync(p);
    const { hits, stats } = scanBuffer(buf, canary);
    files.push({ path: p, bytes: buf.length, hits: hits.length, streamsOpened: stats.streams, streamsWithHit: stats.streamsWithHit, base64Runs: stats.b64, sample: hits.slice(0, 3) });
  }
  return { canary, totalHits: files.reduce((s, f) => s + f.hits, 0), streamsWithHit: files.reduce((s, f) => s + f.streamsWithHit, 0), files };
}
