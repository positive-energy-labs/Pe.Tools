import { z } from "zod";
import { receiptTargetSchema } from "./action-receipts.ts";
import { callerSchema } from "./caller.ts";
import { retainedBasisSchema } from "./receipt-evidence.ts";

export const NOTICE_GROUPS = ["waits", "working", "interrupted", "failed", "unread"] as const;
const noticeGroupSchema = z.enum(NOTICE_GROUPS);

const noticeActSchema = z.strictObject({ kind: z.literal("automatic-updates") });

export const noticeRowSchema = z.strictObject({
  key: z.string().min(1),
  group: noticeGroupSchema,
  revision: z.int().min(0),
  verb: z.string().min(1),
  what: z.string(),
  where: z.string(),
  says: z.string().nullable(),
  at: z.string().nullable(),
  url: z.string().nullable(),
  refusal: z.string().optional(),
  detail: z.string().optional(),
  visibleDetail: z.string().optional(),
  act: noticeActSchema.nullable(),
});

export const registerRowSchema = noticeRowSchema.extend({
  threadId: z.string().min(1).nullable(),
  delivery: z.enum(["ask", "terminal", "quiet"]),
  author: callerSchema.nullable(),
  basis: retainedBasisSchema.nullable(),
  target: receiptTargetSchema.nullable(),
});
export type RegisterRow = z.infer<typeof registerRowSchema>;
