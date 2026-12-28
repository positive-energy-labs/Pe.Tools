import { z } from "zod";
import { documentActTargetSchema } from "@pe/host-contracts/agent";

const sdkDocumentActSchema = z.object(documentActTargetSchema.unwrap().shape);

export function documentCensus(rows: readonly unknown[]) {
  const documents = rows.flatMap((row) => {
    const result = sdkDocumentActSchema.safeParse(row);
    return result.success ? [result.data] : [];
  });
  const keys = new Set(documents.map((document) => document.key));
  if (documents.length !== rows.length || keys.size !== documents.length)
    throw Error("The document census has missing fences or duplicate keys");
  return documents.sort((a, b) => a.key.localeCompare(b.key));
}
