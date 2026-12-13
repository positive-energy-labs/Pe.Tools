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
