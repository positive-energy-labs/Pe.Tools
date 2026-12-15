import {
  documentKeySchema,
  openFenceSchema,
  nativeProcessSchema,
  measuredDisplayUnitSchema,
} from "@pe/host-contracts/agent";
import { z } from "zod";

/* ── Catalog (revit.catalog.schedules, Summary) — every schedule in the document ── */

const scheduleCatalogEntrySchema = z.object({
  scheduleId: z.number().int(),
  /** The schedule's Work id (document address + UniqueId); null when the document has no path. */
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

/* ── Snapshot (revit.detail.schedules, Rows + includeBindings) ─────────────── */

const scheduleColumnSchema = z.object({
  columnNumber: z.number().int(),
  headerText: z.string(),
  fieldName: z.string(),
  isCalculated: z.boolean().default(false),
  isCombinedParameter: z.boolean().default(false),
  /** The field's declared spec, as `revit.detail.schedules` sends it (`dataTypeId` is the TypeId). */
  parameter: z
    .object({ definition: z.object({ dataTypeId: z.string().nullish() }).nullish() })
    .nullish(),
});

/**
 * One native parameter behind a rendered cell: the reviewed evidence `schedule.cells.apply` compares
 * inside its transaction. Every field is required; `hasValue` keeps unset apart from stored zero/empty.
 */
const scheduleCellBindingTargetSchema = z.object({
  elementId: z.number().int(),
  parameterId: z.number().int(),
  parameterName: z.string().nullish(),
  storageType: z.string(),
  isReadOnly: z.boolean(),
  hasValue: z.boolean(),
  rawValue: z.string().nullable(),
  elementLabel: z.string().nullish(),
  uniqueId: z.string().nullish(),
  scope: z.string().nullish(),
  displayValue: z.string().nullish(),
});

/** The write surface behind one rendered cell — the reviewed binding push hands back unchanged. */
const scheduleCellBindingSchema = z.object({
  columnNumber: z.number().int(),
  targetElementIds: z.array(z.number().int()).default([]),
  parameterName: z.string().nullish(),
  parameterId: z.number().int().nullish(),
  storageType: z.string(),
  rawValue: z.string().nullish(),
  displayValue: z.string().nullish(),
  isTypeParameter: z.boolean().default(false),
  isEditable: z.boolean().default(false),
  /** Why the cell is not writable (None when it is). */
  blocker: z.string().default("None"),
  hasMixedValues: z.boolean().default(false),
  /** Required: a capture without per-target evidence cannot arm a push. */
  targets: z.array(scheduleCellBindingTargetSchema),
  /** The unit this column renders, when it measures anything. */
  displayUnit: measuredDisplayUnitSchema.nullish(),
});

const scheduleRowSchema = z.object({
  rowNumber: z.number().int(),
  kind: z.string().default("Data"),
  values: z.array(z.string()).default([]),
  subjectIds: z.array(z.number().int()).default([]),
  bindings: z.array(scheduleCellBindingSchema).default([]),
});

export const scheduleGridSnapshotSchema = z.object({
  scheduleId: z.number().int(),
  scheduleUniqueId: z.string().nullish(),
  scheduleName: z.string(),
  documentTitle: z.string().nullish(),
  columns: z.array(scheduleColumnSchema),
  rows: z.array(scheduleRowSchema),
  truncated: z.boolean().default(false),
  pageTruncated: z.boolean().default(false),
  takenAt: z.string().nullish(),
});

export const scheduleReadingSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  capturedAt: z.string(),
  // Existing ID-addressed readings in cache.db predate these stamps. Never invent one on load.
  target: z
    .object({ key: documentKeySchema, fence: openFenceSchema, session: z.string().min(1) })
    .optional(),
  version: z.string().min(1).optional(),
  process: nativeProcessSchema,
  document: documentKeySchema,
  workspaceId: z.string().min(1),
  snapshot: scheduleGridSnapshotSchema,
});
export type ScheduleReading = z.infer<typeof scheduleReadingSchema>;
