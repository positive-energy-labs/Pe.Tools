import {
  sha256WireBytes,
  sha256WirePair,
  type VerifiedNativeEvidence,
} from "@pe/host-internal/native-evidence";

interface VerifiedEntry {
  readonly stepId: string;
  readonly transport: "bridge" | "sdk";
  readonly sha256: string;
}

const registry = new WeakMap<VerifiedNativeEvidence, VerifiedEntry>();

function byteLengthOf(raw: string | Uint8Array): number {
  if (typeof raw === "string") return Buffer.byteLength(raw, "utf8");
  if (raw instanceof Uint8Array) return raw.byteLength;
  throw new TypeError("Native evidence must be raw wire bytes (string or Uint8Array)");
}

function sealToken(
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

/**
 * Internal transport-only mint. Guarded by `action-authority.guard.test.ts`: ONLY the two native
 * transport decoders (`sdk-bridge-transport.ts`, `sdk-dispatch.ts`, `native-receipts.ts`) may call it.
 */
export function mintTransportEvidence(
  stepId: string,
  transport: "bridge" | "sdk",
  wire: string | Uint8Array,
): VerifiedNativeEvidence {
  if (byteLengthOf(wire) === 0)
    throw new Error("Cannot mint native evidence from empty wire bytes");
  return sealToken(stepId, transport, sha256WireBytes(wire));
}

/**
 * Internal transport-only pair mint (e.g. start-recovery `op result` + `session list`, or bridge
 * `op result` + live `GET /op/<id>`). Guarded by `action-authority.guard.test.ts`.
 */
export function combineTransportEvidence(
  stepId: string,
  transport: "bridge" | "sdk",
  firstWire: string | Uint8Array,
  secondWire: string | Uint8Array,
): VerifiedNativeEvidence {
  if (byteLengthOf(firstWire) === 0 || byteLengthOf(secondWire) === 0)
    throw new Error("Cannot combine empty wire bytes into native evidence");
  return sealToken(stepId, transport, sha256WirePair(firstWire, secondWire));
}

/** Verify a sealed token against its expected stepId (and optional transport), returning its 64-hex digest or null. */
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
