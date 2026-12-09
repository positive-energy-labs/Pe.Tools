import { createHash } from "node:crypto";

declare const verifiedNativeEvidenceBrand: unique symbol;

/**
 * Opaque, branded proof minted solely from raw wire bytes actually received from the native
 * bridge HTTP reply or the `pe-revit` CLI stdout. Never constructible from plain objects or
 * projected ActionStep fields.
 */
export interface VerifiedNativeEvidence {
  readonly [verifiedNativeEvidenceBrand]: "VerifiedNativeEvidence";
  readonly stepId: string;
  readonly transport: "bridge" | "sdk";
  readonly sha256: string;
}

interface VerifiedEntry {
  readonly stepId: string;
  readonly transport: "bridge" | "sdk";
  readonly sha256: string;
}

const registry = new WeakMap<VerifiedNativeEvidence, VerifiedEntry>();

function toWireBytes(raw: string | Uint8Array): Uint8Array {
  if (typeof raw === "string") return Buffer.from(raw, "utf8");
  if (raw instanceof Uint8Array) return raw;
  throw new TypeError("Native evidence must be raw wire bytes (string or Uint8Array)");
}

/** SHA-256 hex digest of raw wire bytes received from a native transport. */
export function sha256WireBytes(raw: string | Uint8Array): string {
  return createHash("sha256").update(toWireBytes(raw)).digest("hex");
}

/** Unambiguous length-delimited SHA-256 hex digest of an ordered pair of raw wire payloads. */
export function sha256WirePair(first: string | Uint8Array, second: string | Uint8Array): string {
  const a = toWireBytes(first);
  const b = toWireBytes(second);
  return createHash("sha256")
    .update(`${a.byteLength}:`)
    .update(a)
    .update(`\n${b.byteLength}:`)
    .update(b)
    .digest("hex");
}

function registerToken(
  stepId: string,
  transport: "bridge" | "sdk",
  sha256: string,
): VerifiedNativeEvidence {
  if (!stepId.length) throw new Error("VerifiedNativeEvidence requires a non-empty stepId");
  const token = Object.freeze({
    stepId,
    transport,
    sha256,
  }) as VerifiedNativeEvidence;
  registry.set(token, { stepId, transport, sha256 });
  return token;
}

/** Mint a branded evidence token from raw received wire bytes (bridge HTTP body or CLI stdout). */
export function mintVerifiedNativeEvidence(
  stepId: string,
  transport: "bridge" | "sdk",
  wire: string | Uint8Array,
): VerifiedNativeEvidence {
  const bytes = toWireBytes(wire);
  if (bytes.byteLength === 0) throw new Error("Cannot mint native evidence from empty wire bytes");
  return registerToken(stepId, transport, createHash("sha256").update(bytes).digest("hex"));
}

/** Mint a branded evidence token from a pair of raw wire payloads (e.g. start-recovery or live bridge GET). */
export function combineVerifiedEvidence(
  stepId: string,
  transport: "bridge" | "sdk",
  firstWire: string | Uint8Array,
  secondWire: string | Uint8Array,
): VerifiedNativeEvidence {
  const a = toWireBytes(firstWire);
  const b = toWireBytes(secondWire);
  if (a.byteLength === 0 || b.byteLength === 0)
    throw new Error("Cannot combine empty wire bytes into native evidence");
  return registerToken(stepId, transport, sha256WirePair(a, b));
}

/** Verify a branded token against its expected stepId (and optional transport), returning its 64-hex digest or null. */
export function verifiedEvidenceSha(
  stepId: string,
  token: VerifiedNativeEvidence | undefined,
  transport?: "bridge" | "sdk",
): string | null {
  if (!token) return null;
  const entry = registry.get(token);
  if (!entry) return null;
  if (entry.stepId !== stepId) return null;
  if (transport !== undefined && entry.transport !== transport) return null;
  return entry.sha256;
}
