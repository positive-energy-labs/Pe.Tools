/** A minimal, deterministic ustar writer and reader. The output opens with the system `tar`. */
import * as fs from "node:fs";

const BLOCK = 512;

function header(name: string, size: number): Buffer {
  if (Buffer.byteLength(name) > 100) throw new Error(`tar name too long: ${name}`);
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, 8, "ascii");
  h.write("0000000\0", 108, 8, "ascii");
  h.write("0000000\0", 116, 8, "ascii");
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  h.write("00000000000\0", 136, 12, "ascii"); // mtime 0: byte-identical shares for identical input
  h.write("        ", 148, 8, "ascii");
  h.write("0", 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}

export class TarWriter {
  private fd: number;
  bytes = 0;
  constructor(file: string) {
    this.fd = fs.openSync(file, "wx");
  }
  add(name: string, data: Uint8Array) {
    const pad = (BLOCK - (data.byteLength % BLOCK)) % BLOCK;
    fs.writeSync(this.fd, header(name, data.byteLength));
    fs.writeSync(this.fd, data);
    if (pad) fs.writeSync(this.fd, Buffer.alloc(pad));
    this.bytes += BLOCK + data.byteLength + pad;
  }
  close() {
    fs.writeSync(this.fd, Buffer.alloc(BLOCK * 2));
    this.bytes += BLOCK * 2;
    fs.fsyncSync(this.fd);
    fs.closeSync(this.fd);
  }
}

/** Throws on a truncated or malformed archive, so a torn share never half-imports. */
export function readTar(file: string): { name: string; data: Buffer }[] {
  const buf = fs.readFileSync(file);
  const out: { name: string; data: Buffer }[] = [];
  let at = 0;
  let ended = false;
  while (at + BLOCK <= buf.length) {
    const h = buf.subarray(at, at + BLOCK);
    if (h.every((b) => b === 0)) {
      ended = true;
      break;
    }
    const stored = parseInt(h.subarray(148, 156).toString("ascii").replace(/\0.*$/, "").trim(), 8);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    if (sum !== stored) throw new Error(`tar header checksum mismatch at ${at}`);
    const name = h.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(h.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim(), 8);
    const start = at + BLOCK;
    if (start + size > buf.length) throw new Error(`tar entry ${name} is truncated`);
    out.push({ name, data: buf.subarray(start, start + size) });
    at = start + size + ((BLOCK - (size % BLOCK)) % BLOCK);
  }
  if (!ended) throw new Error("tar archive has no end marker (truncated)");
  return out;
}
