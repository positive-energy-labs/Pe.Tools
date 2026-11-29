import { z } from "zod";
import { documentActTargetSchema, documentKeySchema, openFenceSchema } from "@pe/agent-contracts";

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
export function documentCensus(rows: readonly { key?: unknown; fence?: unknown }[]) {
  const documents = rows.map(
    ({ key, fence }) => documentActTargetSchema.safeParse({ key, fence }).data,
  );
  const keys = new Set(documents.map((document) => document?.key));
  if (keys.has(undefined) || keys.size !== documents.length)
    throw Error("The document census has missing fences or duplicate keys");
  return documents.map((document) => document!).sort((a, b) => a.key.localeCompare(b.key));
}
