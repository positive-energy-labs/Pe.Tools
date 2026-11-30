import { Schema } from "effect";
import { z } from "zod";
import { effectDecoder } from "@pe/host-contracts/decoders";
import { RunRef, SessionView } from "./pea-session.ts";
import { receiptSchema } from "./receipts.ts";

/** The session transcript and its Pe receipts, joined by run identity. */
export const threadExportSchema = z.object({
  schemaVersion: z.literal(2),
  kind: z.literal("pea-thread"),
  capturedAt: z.iso.datetime(),
  threadId: z.string().min(1),
  session: effectDecoder(Schema.toEncoded(SessionView)),
  runs: z.array(
    z.object({
      ref: effectDecoder(Schema.toEncoded(RunRef)),
      receipts: z.array(receiptSchema),
    }),
  ),
  unboundReceipts: z.array(receiptSchema),
});
export type ThreadExport = z.infer<typeof threadExportSchema>;
