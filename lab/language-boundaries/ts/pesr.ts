/** Node-side PESR v1 client (Pe.Space.Runner's framing) over a persistent C# child, with per-crossing accounting. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Crossing, Rpc } from "./boundaries.ts";

export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

export function frame(json: Uint8Array, chunk?: { sha: string; bytes: Uint8Array }): Uint8Array {
  const parts: Uint8Array[] = [];
  const h = Buffer.alloc(12); h.write("PESR", 0, "ascii"); h.writeUInt32LE(1, 4); h.writeUInt32LE(json.length, 8);
  parts.push(h, json);
  const n = Buffer.alloc(4); n.writeUInt32LE(chunk ? 1 : 0); parts.push(n);
  if (chunk) {
    const l = Buffer.alloc(4); l.writeUInt32LE(64); parts.push(l, Buffer.from(chunk.sha, "ascii"));
    const b = Buffer.alloc(4); b.writeUInt32LE(chunk.bytes.length); parts.push(b, chunk.bytes);
  }
  return Buffer.concat(parts);
}

export class Engine {
  readonly child: ChildProcessWithoutNullStreams;
  private buf = Buffer.alloc(0);
  private waiters: ((b: Buffer) => void)[] = [];
  readonly spawnedAt = performance.now();
  constructor(cmd: string[], env: NodeJS.ProcessEnv = process.env) {
    this.child = spawn(cmd[0]!, [...cmd.slice(1), "--serve"], { stdio: ["pipe", "pipe", "pipe"], env });
    this.child.stderr.on("data", (d) => process.stderr.write(`[engine] ${d}`));
    this.child.stdout.on("data", (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); this.drain(); });
  }
  private drain() {
    while (this.buf.length >= 12 && this.waiters.length) {
      const len = this.buf.readUInt32LE(8);
      if (this.buf.length < 12 + len + 4) return;
      const body = this.buf.subarray(12, 12 + len);
      this.buf = this.buf.subarray(12 + len + 4);
      this.waiters.shift()!(Buffer.from(body));
    }
  }
  rpc: Rpc = async (request, chunk) => {
    const t0 = performance.now();
    const json = Buffer.from(JSON.stringify(request));
    const serializeMs = performance.now() - t0;
    const f = frame(json, chunk);
    const reply = new Promise<Buffer>((r) => this.waiters.push(r));
    this.child.stdin.write(f);
    const raw = await reply;
    const p0 = performance.now();
    const body = JSON.parse(raw.toString("utf8"));
    const parseMs = performance.now() - p0;
    const crossing: Crossing = { op: (request as any).op, requestBytes: f.length - (chunk?.bytes.length ?? 0), responseBytes: raw.length + 16, chunkBytes: chunk?.bytes.length ?? 0,
      serializeMs, parseMs, wallMs: performance.now() - t0, engineMs: body.ms };
    return { body, crossing };
  };
  /** Pipe a frame built elsewhere (the browser) to the engine verbatim; resolves with the reply's JSON bytes. */
  relay(f: Uint8Array): Promise<Buffer> {
    const reply = new Promise<Buffer>((r) => this.waiters.push(r));
    this.child.stdin.write(f);
    return reply;
  }
  /** Peak RSS (VmHWM) of the child in KiB, read before it exits. */
  peakRssKiB() { return vmHwm(this.child.pid!); }
  async close() { this.child.stdin.end(); await new Promise((r) => this.child.once("exit", r)); }
}

export function vmHwm(pid: number): number | null {
  try { const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8")); return m ? Number(m[1]) : null; } catch { return null; }
}
