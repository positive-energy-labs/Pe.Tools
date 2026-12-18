/**
 * Canonical bytes and identity. Every durable thing in all three challengers is an immutable
 * `Obj` whose id is the SHA-256 of its exact bytes, so the three stores must agree byte for byte
 * on every id for the same scenario (the harness asserts that).
 */
import { createHash } from "node:crypto";

export interface Obj {
  /** sha256 hex of `bytes`. */
  readonly id: string;
  /** "blob" for opaque payload bytes, otherwise the record kind. */
  readonly kind: string;
  readonly bytes: Uint8Array;
}

export const sha256 = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Deterministic JSON: sorted keys, no whitespace, `undefined` members dropped. */
export function canon(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canon(v === undefined ? null : v)).join(",")}]`;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`;
}

export const blob = (bytes: Uint8Array): Obj => ({ id: sha256(bytes), kind: "blob", bytes });

export function record<T extends { kind: string }>(body: T): Obj {
  const bytes = Buffer.from(canon(body), "utf8");
  return { id: sha256(bytes), kind: body.kind, bytes };
}

export const parse = <T = any>(o: Obj): T => JSON.parse(Buffer.from(o.bytes).toString("utf8")) as T;

/** Deterministic PRNG so every run and every store sees identical payload bytes. */
export function prng(seedText: string): () => number {
  let a = createHash("sha256").update(seedText).digest().readUInt32LE(0);
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const hexOf = (rand: () => number, n: number): string => {
  let s = "";
  while (s.length < n) s += Math.floor(rand() * 16).toString(16);
  return s;
};

/** A UUID-shaped id drawn from a seeded stream: reproducible, never a clock or a machine name. */
export const uuidOf = (rand: () => number): string => {
  const h = hexOf(rand, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
