import { z } from "zod";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";

/**
 * The one change stream (ADR 0067, Contract 3): `GET /feed?after=<seq>` is Server-Sent Events over
 * `pe.db` `host_fact`, one stream per browser tab. Three frames:
 *
 * - `event: fact`, `id: <seq>`, data {@link feedFactSchema}: one published fact, in `seq` order.
 * - `event: gap`, data {@link feedCursorSchema}: the host no longer holds every fact after the
 *   reader's `after`. The reader re-reads each snapshot it holds; the stream continues after `seq`.
 * - `event: ping`, data {@link feedCursorSchema}: the stream has delivered everything up to `seq`.
 *   Sent on open and as a heartbeat.
 *
 * A reader keeps the last `seq` it saw and reconnects with `?after=<seq>`, so it neither misses nor
 * repeats a fact. Without `after` the stream starts at the newest fact.
 */
export const FEED_PATH = "/feed";

export const feedEventSchema = z.discriminatedUnion("kind", [
  /** A Work reached `revision`. `key` is its address (`workKey`). */
  z.strictObject({
    kind: z.literal("work"),
    key: z.string(),
    revision: z.number().int().nonnegative(),
  }),
  /** A value read under `key` is out of date. */
  z.strictObject({ kind: z.literal("reading"), key: z.string() }),
  /** A command's receipt moved. `held` is the notice of a guarded act (ADR 0038, ADR 0052). */
  z.strictObject({
    kind: z.literal("command"),
    id: z.string(),
    key: z.string(),
    state: z.enum(["running", "succeeded", "failed", "unknown", "incomplete", "cancelled"]),
    held: z.string().nullable(),
  }),
  z.strictObject({
    kind: z.literal("document"),
    action: z.enum(["document-opened", "document-closed", "document-moved"]),
    document: documentKeySchema,
    next: documentKeySchema.nullable(),
  }),
]);
export type FeedEvent = z.infer<typeof feedEventSchema>;

export const feedFactSchema = z.strictObject({
  seq: z.number().int().positive(),
  event: feedEventSchema,
});
export type FeedFact = z.infer<typeof feedFactSchema>;

export const feedCursorSchema = z.strictObject({ seq: z.number().int().nonnegative() });

/** The reading key every value read from one Revit document is out of date under when it changes. */
export const documentReadingKey = (document: DocumentKey) => `document:${document}`;
