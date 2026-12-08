import { z } from "zod";
import type { Command } from "./command.ts";
import { packageIdSchema, packageMemberPathSchema } from "./contribution.ts";
import { documentActTargetSchema } from "./document-key.ts";
import { familyExecutionOptionsSchema, revitDataIssueSchema } from "./families.ts";
import { familyNativeApplyResultSchema } from "./family-actions.ts";
import {
  podMemberSchema,
  podMemberSourceSchema,
  settingsRouteState,
  type PodMember,
} from "./settings.ts";

export const SCHEDULE_MEMBER_DIR = "settings/schedules/";
export const SCHEDULE_PROFILE_SCHEMA = "/schemas/settings/CmdScheduleManager/schedules.json";
export const SCHEDULE_BATCH_SCHEMA = "/schemas/settings/CmdScheduleManager/batch.json";
export const FAMILY_MODEL_SCHEMA = "/schemas/settings/FamilyFoundry/models.json";
export const FAMILY_PATCH_SCHEMA = "/schemas/settings/FamilyFoundry/patches.json";

export const scheduleApplyInputSchema = z.strictObject({
  member: podMemberSchema.optional(),
});
export type ScheduleApplyInput = z.infer<typeof scheduleApplyInputSchema>;

export const scheduleMemberReceiptSchema = z.object({
  pod: packageIdSchema,
  path: packageMemberPathSchema,
  success: z.boolean(),
  scheduleId: z.number().int().optional(),
  scheduleName: z.string().optional(),
  appliedFieldCount: z.number().int().nonnegative().optional(),
  skipped: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
  receiptPath: z.string().nullish(),
  error: z.string().optional(),
});
export type ScheduleMemberReceipt = z.infer<typeof scheduleMemberReceiptSchema>;

export const scheduleApplyResultSchema = z.object({
  executionContext: documentActTargetSchema,
  batch: z.boolean(),
  member: podMemberSchema,
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  members: z.array(scheduleMemberReceiptSchema),
});
export type ScheduleApplyResult = z.infer<typeof scheduleApplyResultSchema>;

export const scheduleCaptureInputSchema = z.strictObject({
  pod: packageIdSchema,
  scheduleId: z.number().int(),
  path: packageMemberPathSchema.optional(),
});
export type ScheduleCaptureInput = z.infer<typeof scheduleCaptureInputSchema>;

export const scheduleCaptureResultSchema = z.object({
  executionContext: documentActTargetSchema,
  member: podMemberSourceSchema,
  scheduleName: z.string(),
  run: z.string(),
});
export type ScheduleCaptureResult = z.infer<typeof scheduleCaptureResultSchema>;

export const familyApplyInputSchema = z.strictObject({
  member: podMemberSchema.optional(),
  executionOptions: familyExecutionOptionsSchema.optional(),
});
export type FamilyApplyInput = z.infer<typeof familyApplyInputSchema>;

export const familyApplySingleResultSchema = z.object({
  executionContext: documentActTargetSchema,
  member: podMemberSchema,
  native: familyNativeApplyResultSchema,
});
export type FamilyApplySingleResult = z.infer<typeof familyApplySingleResultSchema>;

export const familyCaptureInputSchema = z.strictObject({
  pod: packageIdSchema,
  path: packageMemberPathSchema.optional(),
});
export type FamilyCaptureInput = z.infer<typeof familyCaptureInputSchema>;

export const familyCaptureResultSchema = z.object({
  executionContext: documentActTargetSchema,
  member: podMemberSourceSchema,
  familyName: z.string(),
  unmodeledCount: z.number().int().nonnegative(),
  coverage: z.record(z.string(), z.string()),
  issues: z.array(revitDataIssueSchema),
  run: z.string(),
});
export type FamilyCaptureResult = z.infer<typeof familyCaptureResultSchema>;

/** Read staged writeIntent for a Pods apply verb, falling back to the open Work basis member. */
export function derivePodsApplyInput<T extends { member?: PodMember }>(
  work: unknown,
  key: string,
  schema: z.ZodType<T>,
): T & { member: PodMember } {
  const doc = settingsRouteState.schema.parse(work);
  const staged = doc.writeIntent[key]?.edit?.value;
  const parsed = schema.parse(staged ?? {});
  const member = parsed.member ?? doc.basis?.member;
  if (!member)
    throw Error(
      `No ${key} member is chosen: open saved bytes or stage writeIntent["${key}"].edit first.`,
    );
  return { ...parsed, member };
}

export const podsActions = {
  "schedule.apply": {
    native: ["schedule.apply"],
    says: "Create one schedule or a sequential schedule batch from a saved Pod member and record per-member receipts.",
    needs: "project-document",
    effect: "command",
    dirties: ["pods"],
    input: scheduleApplyInputSchema,
    result: scheduleApplyResultSchema,
  },
  "schedule.capture": {
    catalogEffect: "SessionWrite",
    native: ["schedule.capture"],
    says: "Capture one Revit schedule definition into a Pod as a new schedule spec member.",
    needs: "project-document",
    effect: "command",
    dirties: ["pods"],
    input: scheduleCaptureInputSchema,
    result: scheduleCaptureResultSchema,
  },
  "family.apply": {
    native: ["family.plan", "family.apply"],
    says: "Plan and reconcile the active Revit family document to a saved Pod family spec, refusing plan drift.",
    needs: "family-document",
    effect: "command",
    dirties: ["pods"],
    input: familyApplyInputSchema,
    result: familyApplySingleResultSchema,
  },
  "family.capture": {
    catalogEffect: "SessionWrite",
    native: ["family.capture"],
    says: "Capture the active Revit family document into a Pod as a new family.json spec member.",
    needs: "family-document",
    effect: "command",
    dirties: ["pods"],
    input: familyCaptureInputSchema,
    result: familyCaptureResultSchema,
  },
} as const satisfies Record<string, Command>;
export type PodsActionKey = keyof typeof podsActions;
