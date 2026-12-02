import { z } from "zod";
import { callerSchema } from "./caller.ts";
import { receiptTargetSchema } from "./action-receipts.ts";
import { retainedBasisSchema } from "./receipt-evidence.ts";

/** In the order the eye takes them; waits and working lead and never fold. */
export const NOTICE_GROUPS = ["waits", "working", "interrupted", "failed", "unread"] as const;
export const noticeGroupSchema = z.enum(NOTICE_GROUPS);
export type NoticeGroup = z.infer<typeof noticeGroupSchema>;

/** The door a row opens, when a press answers it instead of only landing on it. */
export const noticeActSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reply"), threadId: z.string().min(1) }),
  /** A host-restart death: Resume re-sends the turn the restart cut off. */
  z.strictObject({ kind: z.literal("resume"), threadId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("automatic-updates") }),
]);
export type NoticeAct = z.infer<typeof noticeActSchema>;

export const noticeRowSchema = z.strictObject({
  /** Stable per subject: `thread:<id>`, `action:<id>`, `work:<id>`, `machine:<line>`, `stored:<path>:<sha256>`. */
  key: z.string().min(1),
  group: noticeGroupSchema,
  /** Monotonic per key: a card re-raises only when the revision moves. */
  revision: z.int().min(0),
  /** The one word that says what the row is: asks, held, running, failed, done, machine… */
  verb: z.string().min(1),
  what: z.string(),
  where: z.string(),
  /** The row's own sentence: the ask, the error, the outcome. Null is an honest nothing. */
  says: z.string().nullable(),
  at: z.string().nullable(),
  /** The resource address; null is an explicit refusal to invent one. */
  url: z.string().nullable(),
  refusal: z.string().optional(),
  /** The raw failure text `says` folds; the row offers it to copy. */
  detail: z.string().optional(),
  /** Display-ready second line; only tier-save receipts opt in. Raw detail stays folded. */
  visibleDetail: z.string().optional(),
  act: noticeActSchema.nullable(),
  /** A chat row's latest run: its turn, and the engine's number for it in this chat, which orders
   *  the chat's runs. The transcript acknowledges exactly this run as read. */
  run: z.strictObject({ id: z.string().min(1), ordinal: z.int().min(0) }).optional(),
});
export type NoticeRow = z.infer<typeof noticeRowSchema>;

/** The committed Register row carries source identity independently of presentation text. */
export const registerRowSchema = noticeRowSchema.extend({
  threadId: z.string().min(1).nullable(),
  delivery: z.enum(["ask", "terminal", "quiet"]),
  author: callerSchema.nullable(),
  basis: retainedBasisSchema.nullable(),
  target: receiptTargetSchema.nullable(),
});
export type RegisterRow = z.infer<typeof registerRowSchema>;
