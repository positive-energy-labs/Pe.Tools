import {
  documentKeySchema,
  nativeProcessSchema,
  scheduleGridSnapshotSchema,
} from "@pe/host-contracts/agent";
import { z } from "zod";

const scheduleCatalogEntrySchema = z.object({
  scheduleId: z.number().int(),
  workspaceId: z.string().nullish(),
  name: z.string(),
  categoryName: z.string().nullish(),
  rowCount: z.number().int().default(0),
  isPlacedOnSheet: z.boolean().default(false),
});

export const scheduleCatalogSchema = z.object({
  documentTitle: z.string().nullish(),
  schedules: z.array(scheduleCatalogEntrySchema),
});

export const scheduleReadingSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  capturedAt: z.string(),
  process: nativeProcessSchema,
  document: documentKeySchema,
  workspaceId: z.string().min(1),
  snapshot: scheduleGridSnapshotSchema,
});
export type ScheduleReading = z.infer<typeof scheduleReadingSchema>;
