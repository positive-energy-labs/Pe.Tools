import { z } from "zod";
import { Schema } from "effect";
import { effectDecoder } from "@pe/host-contracts/decoders";
import { SessionRow } from "./pea-session.ts";
import { threadHeadSchema } from "./target.ts";

const sessionTargetRowSchema = z.object({
  session: effectDecoder(Schema.toEncoded(SessionRow)),
  head: threadHeadSchema,
});
export type SessionTargetRow = z.infer<typeof sessionTargetRowSchema>;

// Machine and SDK recents have interface-only contracts; the producer retains their decode authority.
export const openData = z.object({
  machine: z.unknown(),
  recents: z.unknown(),
  threads: z.array(sessionTargetRowSchema),
});
