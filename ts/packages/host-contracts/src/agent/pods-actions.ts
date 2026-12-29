import { z } from "zod";
import type { Command } from "./command.ts";
import { packageIdSchema, packageMemberPathSchema } from "./contribution.ts";
import { documentActTargetSchema } from "./document-key.ts";
import {
  podMemberSchema,
  podMemberSourceSchema,
  podsRouteState,
  type PodMember,
} from "./settings.ts";
export const SCHEDULE_PROFILE_SCHEMA = "/schemas/settings/CmdScheduleManager/schedules.json";
export const SCHEDULE_BATCH_SCHEMA = "/schemas/settings/CmdScheduleManager/batch.json";
export const FAMILY_MODEL_SCHEMA = "/schemas/settings/FamilyFoundry/models.json";
export const FAMILY_PATCH_SCHEMA = "/schemas/settings/FamilyFoundry/patches.json";

export const scheduleApplyInputSchema = z.strictObject({
  member: podMemberSchema.optional(),
});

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
  uncertain: z.literal(true).optional(),
  notRun: z.literal(true).optional(),
});

export const scheduleApplyResultSchema = z.object({
  executionContext: documentActTargetSchema,
  batch: z.boolean(),
  member: podMemberSchema,
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  uncertain: z.number().int().nonnegative().default(0),
  notRun: z.number().int().nonnegative().default(0),
  members: z.array(scheduleMemberReceiptSchema),
});
export type ScheduleApplyResult = z.infer<typeof scheduleApplyResultSchema>;

const scheduleCaptureInputSchema = z.strictObject({
  pod: packageIdSchema,
  scheduleId: z.number().int(),
  path: packageMemberPathSchema.optional(),
});

export const scheduleCaptureResultSchema = z.object({
  executionContext: documentActTargetSchema,
  member: podMemberSourceSchema,
  scheduleName: z.string(),
  run: z.string(),
});
export type ScheduleCaptureResult = z.infer<typeof scheduleCaptureResultSchema>;

export function derivePodsApplyInput<T extends { member?: PodMember }>(
  work: unknown,
  key: string,
  schema: z.ZodType<T>,
): T & { member: PodMember } {
  const doc = podsRouteState.schema.parse(work);
  const staged = doc.writeIntent[key]?.edit?.value;
  const parsed = schema.parse(staged ?? {});
  const file = doc.basis?.file;
  const member =
    parsed.member ??
    (file?.home.startsWith("pod:") ? { pod: file.home.slice(4), path: file.path } : undefined);
  if (!member)
    throw Error(
      `No ${key} member is chosen: open saved bytes or stage writeIntent["${key}"].edit first.`,
    );
  return { ...parsed, member };
}

export const podsActions = {
  "schedule.apply": {
    native: ["schedule.apply"],
    title: "Create schedules from a saved template",
    finds: [
      "create schedule",
      "make a schedule",
      "new schedule",
      "schedule template",
      "standard schedules",
      "office schedules",
      "set up schedules",
      "firm's standard schedule",
      "schedule layout",
      "for everybody",
    ],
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
    title: "Save a schedule as a reusable template",
    finds: [
      "save schedule template",
      "copy a schedule",
      "reuse this schedule",
      "schedule standard",
      "like the last job",
      "look the same",
      "copy the format",
      "firm's standard schedule",
      "schedule layout",
      "keep this schedule for the firm",
    ],
    says: "Capture one Revit schedule definition into a Pod as a new schedule spec member.",
    needs: "project-document",
    effect: "command",
    dirties: ["pods"],
    input: scheduleCaptureInputSchema,
    result: scheduleCaptureResultSchema,
  },
} as const satisfies Record<string, Command>;
