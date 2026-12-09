import { createHash } from "node:crypto";

declare const verifiedNativeEvidenceBrand: unique symbol;

/**
 * Opaque, branded proof minted solely inside the host's two native wire transport decoders
 * (`sdk-bridge-transport.ts` for HTTP replies and `sdk-dispatch.ts`/`native-receipts.ts` for
 * `pe-revit` CLI stdout). Never constructible from plain objects or projected ActionStep fields.
 */
export interface VerifiedNativeEvidence {
  readonly [verifiedNativeEvidenceBrand]: "VerifiedNativeEvidence";
  readonly stepId: string;
  readonly transport: "bridge" | "sdk";
  readonly sha256: string;
}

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
