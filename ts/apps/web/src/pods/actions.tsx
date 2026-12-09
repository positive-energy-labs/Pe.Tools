import { z } from "zod";
import {
  FAMILY_MODEL_SCHEMA,
  FAMILY_PATCH_SCHEMA,
  SCHEDULE_BATCH_SCHEMA,
  SCHEDULE_PROFILE_SCHEMA,
  routeAddress,
  scheduleApplyResultSchema,
  type DocumentKey,
  type ScheduleApplyResult,
} from "@pe/host-contracts/agent";

export type PodMemberKind = "schedule" | "schedule-batch" | "family" | "other";

const batchFilesSchema = z.object({ ScheduleFiles: z.array(z.string()) });

export function podMemberKind(schemaRef: string | null | undefined, draft?: string): PodMemberKind {
  if (schemaRef?.endsWith(SCHEDULE_BATCH_SCHEMA)) return "schedule-batch";
  if (schemaRef?.endsWith(SCHEDULE_PROFILE_SCHEMA)) return "schedule";
  if (schemaRef?.endsWith(FAMILY_MODEL_SCHEMA) || schemaRef?.endsWith(FAMILY_PATCH_SCHEMA))
    return "family";
  if (draft) {
    try {
      if (batchFilesSchema.safeParse(JSON.parse(draft.replace(/^\uFEFF/, ""))).success)
        return "schedule-batch";
    } catch {
      /* non-JSON drafts stay "other" */
    }
  }
  return "other";
}

export function parseBatchScheduleFiles(draft: string | undefined): string[] {
  if (!draft) return [];
  try {
    const parsed = batchFilesSchema.safeParse(JSON.parse(draft.replace(/^\uFEFF/, "")));
    if (!parsed.success) return [];
    return parsed.data.ScheduleFiles.filter((entry) => entry.trim().length > 0).map((entry) => {
      const normalized = entry.replace(/\\/g, "/").replace(/^\/+/, "");
      return normalized.startsWith("settings/") ? normalized : `settings/${normalized}`;
    });
  } catch {
    return [];
  }
}

export function parseScheduleApplyOutcome(raw: unknown): ScheduleApplyResult | null {
  const parsed = scheduleApplyResultSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function familyFoundryHref(docKey: DocumentKey | null): string {
  return routeAddress("families").link({}, { target: docKey ?? undefined });
}
