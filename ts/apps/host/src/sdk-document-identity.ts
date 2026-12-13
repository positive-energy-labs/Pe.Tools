import { z } from "zod";
import {
  documentActTargetSchema,
  documentKeySchema,
  openFenceSchema,
} from "@pe/host-contracts/agent";

// The CLI envelope (beta.226 on) keeps CLR property names on the nested identity records.
// Decode those wire records before publishing the camelCase identity shared with the bridge.
export const cliFence = z
  .union([
    openFenceSchema,
    z
      .strictObject({ IncarnationId: z.string(), OpenId: z.string(), KeyEpoch: z.number() })
      .transform(({ IncarnationId, OpenId, KeyEpoch }) => ({
        incarnationId: IncarnationId,
        openId: OpenId,
        keyEpoch: KeyEpoch,
      }))
      .pipe(openFenceSchema),
  ])
  .nullable();

export const sdkDocumentActSchema = z.object({
  key: documentKeySchema,
  fence: cliFence.unwrap(),
});

/** One exact census, canonical across order-only changes in the roster. */
const censusRow = z.object(documentActTargetSchema.unwrap().shape).readonly();

export function documentCensus(rows: readonly unknown[]) {
  const documents = rows.flatMap((row) => {
    const result = censusRow.safeParse(row);
    return result.success ? [result.data] : [];
  });
  const keys = new Set(documents.map((document) => document.key));
  if (documents.length !== rows.length || keys.size !== documents.length)
    throw Error("The document census has missing fences or duplicate keys");
  return documents.sort((a, b) => a.key.localeCompare(b.key));
}

/** Same process incarnation across SDK census observations and native receipts. */
export async function computeBridgeSessionId(identity: {
  readonly processId: number;
  readonly processStartUtcUnixMs?: number | null;
}): Promise<string | null> {
  const start = identity.processStartUtcUnixMs;
  if (typeof start !== "number" || !Number.isFinite(start) || start <= 0) return null;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${identity.processId}:${start}`),
  );
  return `session-${Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
