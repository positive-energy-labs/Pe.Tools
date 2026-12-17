import {
  documentKeySchema,
  nativeProcessSchema,
  scheduleGridSnapshotSchema,
} from "@pe/host-contracts/agent";
import { z } from "zod";

/* ── Catalog (revit.catalog.schedules, Summary) — every schedule in the document ── */

const scheduleCatalogEntrySchema = z.object({
  scheduleId: z.number().int(),
  /**
   * Where the schedule's retained readings are indexed (document + UniqueId); null when the document
   * has no path. Readings are evidence only: authored edits live in target-keyed Work.
   */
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
