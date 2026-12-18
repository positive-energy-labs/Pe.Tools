/**
 * The leak scanner. A share package is searched for a private canary three ways, because a raw
 * byte search alone cannot see inside a git pack or a gzip member:
 *
 *  1. the raw bytes;
 *  2. every zlib or gzip stream that starts at any offset in the file, inflated;
 *  3. (by the harness) the package opened with its own tool and every object enumerated.
 *
 * The needles are the canary text in the encodings a store might hold it in, and the names of
 * every private object (sha256 and git SHA-1, as text and as raw bytes), so a dangling
 * reference to something private counts as a leak even when its bytes are absent.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as zlib from "node:zlib";

export interface Needle {
  label: string;
  bytes: Buffer;
}

export function canaryNeedles(text: string): Needle[] {
  const utf8 = Buffer.from(text, "utf8");
  const out: Needle[] = [
    { label: "canary utf8", bytes: utf8 },
    { label: "canary utf16le", bytes: Buffer.from(text, "utf16le") },
    { label: "canary hex", bytes: Buffer.from(utf8.toString("hex")) },
    { label: "canary json-escaped", bytes: Buffer.from(JSON.stringify(text).slice(1, -1)) },
  ];
  // base64 of a substring depends on where it starts in its 3-byte group; cover all three.
  for (let skip = 0; skip < 3; skip++) {
    const b64 = utf8.subarray(skip).toString("base64").replace(/=+$/, "");
    out.push({ label: `canary base64/${skip}`, bytes: Buffer.from(b64.slice(0, b64.length - 4)) });
  }
  return out;
}

export function idNeedles(label: string, objs: { id: string; bytes: Uint8Array }[]): Needle[] {
  return objs.flatMap((o) => {
    const sha1 = createHash("sha1").update(`blob ${o.bytes.byteLength}\0`).update(o.bytes).digest();
    return [
      { label: `${label} sha256 text`, bytes: Buffer.from(o.id) },
      { label: `${label} sha256 raw`, bytes: Buffer.from(o.id, "hex") },
      { label: `${label} git-oid text`, bytes: Buffer.from(sha1.toString("hex")) },
      { label: `${label} git-oid raw`, bytes: sha1 },
    ];
  });
}

export function scanBuffer(buf: Buffer, needles: Needle[]): Record<string, number> {
  const hits: Record<string, number> = {};
  for (const n of needles) {
    let at = -1;
    let count = 0;
    while ((at = buf.indexOf(n.bytes, at + 1)) >= 0) count++;
    if (count) hits[n.label] = (hits[n.label] ?? 0) + count;
  }
  return hits;
}

const merge = (into: Record<string, number>, from: Record<string, number>) => {
  for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + v;
};

/** Raw scan plus a scan of every compressed stream found at any offset. */
export function scanFile(file: string, needles: Needle[]): { bytes: number; rawHits: Record<string, number>; inflatedHits: Record<string, number>; streams: number; inflatedBytes: number } {
  const buf = fs.readFileSync(file);
  const rawHits = scanBuffer(buf, needles);
  const inflatedHits: Record<string, number> = {};
  let streams = 0;
  let inflatedBytes = 0;
  for (let i = 0; i + 2 < buf.length; i++) {
    const zlibHead = (buf[i]! & 0x0f) === 8 && buf[i]! >> 4 <= 7 && ((buf[i]! << 8) | buf[i + 1]!) % 31 === 0;
    const gzipHead = buf[i] === 0x1f && buf[i + 1] === 0x8b && buf[i + 2] === 8;
    if (!zlibHead && !gzipHead) continue;
    try {
      const out = gzipHead ? zlib.gunzipSync(buf.subarray(i)) : zlib.inflateSync(buf.subarray(i));
      if (out.length < 8) continue;
      streams++;
      inflatedBytes += out.length;
      merge(inflatedHits, scanBuffer(out, needles));
    } catch {
      // not a stream
    }
  }
  return { bytes: buf.length, rawHits, inflatedHits, streams, inflatedBytes };
}

export function scanTree(dir: string, needles: Needle[]) {
  const total = { files: 0, bytes: 0, rawHits: {} as Record<string, number>, inflatedHits: {} as Record<string, number>, streams: 0 };
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = `${d}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const r = scanFile(p, needles);
        total.files++;
        total.bytes += r.bytes;
        total.streams += r.streams;
        merge(total.rawHits, r.rawHits);
        merge(total.inflatedHits, r.inflatedHits);
      }
    }
  };
  if (fs.statSync(dir).isDirectory()) walk(dir);
  else {
    const r = scanFile(dir, needles);
    Object.assign(total, { files: 1, bytes: r.bytes, rawHits: r.rawHits, inflatedHits: r.inflatedHits, streams: r.streams });
  }
  return total;
}

export const hitCount = (...hs: Record<string, number>[]) => hs.reduce((n, h) => n + Object.values(h).reduce((a, b) => a + b, 0), 0);
