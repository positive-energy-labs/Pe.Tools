import { documentKeySchema } from "./document-key.ts";
import { holdingsReadingSchema } from "./holdings-reading.ts";
import { workAdmissionSchema } from "./work-journal-door.ts";

import { sdkSessionSelectionSchema } from "./sdk-session.ts";
import { z } from "zod";
import { appliedScopeSchema } from "./families.ts";
import { canonicalRouteInput } from "./route-doc.ts";
import { workKey, workKeySchema } from "./route-state.ts";
import { addressSchema, executionTargetSchema } from "./target.ts";
export { shellActResultSchema, shellActSchema } from "./shell-state.ts";

export { addressSchema, type Address } from "./target.ts";

export const observationSchema = z.object({
  at: addressSchema,
  version: z.string().nullable(),
  observedAt: z.iso.datetime(),
});

export { familiesReadProgressSchema } from "./families-progress.ts";
export { holdingsReadingSchema, type HoldingsReadingResult } from "./holdings-reading.ts";

export type Reading<T> =
  | { state: "absent" }
  | { state: "loading"; requestId: string; deadline: number; previous?: T }
  | { state: "ready"; observation: T; changed?: boolean }
  | { state: "stale"; previous: T; reason: "dirtied" | "gap" | "target-changed" | "disconnected" }
  | { state: "failed"; message: string; previous?: T };

const sdkReadingFields = {
  kind: z.literal("sdk"),
  tail: z.number().int().min(1).max(500).optional(),
  year: z.string().min(1).optional(),
  all: z.boolean().optional(),
};
export const sdkMachineReadingSchema = z.strictObject({
  ...sdkReadingFields,
  read: z.enum(["sessions", "doctor", "recents"]),
  session: sdkSessionSelectionSchema.optional(),
});
export const sdkSessionReadingSchema = z.strictObject({
  ...sdkReadingFields,
  read: z.enum(["documents", "dialogs", "logs", "ops"]),
  session: sdkSessionSelectionSchema,
});
export const sdkReadingSchema = z.discriminatedUnion("read", [
  sdkMachineReadingSchema,
  sdkSessionReadingSchema,
  holdingsReadingSchema,
]);

export const readingRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("thread-work") }),
  z.strictObject({ kind: z.literal("machine") }),
  sdkReadingSchema,
  z.discriminatedUnion("binding", [
    workKeySchema.options[0].extend({
      kind: z.literal("work"),
      admission: workAdmissionSchema.optional(),
    }),
    workKeySchema.options[1].extend({
      kind: z.literal("work"),
      admission: workAdmissionSchema.optional(),
    }),
  ]),
  z.strictObject({
    kind: z.literal("work-acks"),
    work: workKeySchema,
    admission: workAdmissionSchema.optional(),
  }),
  z.strictObject({ kind: z.literal("thread-pointers"), thread: z.string().min(1).max(200) }),
  z.strictObject({ kind: z.literal("families-reading"), work: workKeySchema }),
  z.strictObject({
    kind: z.literal("families-matrix"),
    target: documentKeySchema,
    filter: appliedScopeSchema,
  }),
  z.strictObject({
    kind: z.literal("family-readings"),
    work: workKeySchema,
  }),
  z.strictObject({
    kind: z.literal("receipts"),
    scope: z
      .strictObject({ key: workKeySchema, target: executionTargetSchema.nullable() })
      .optional(),
    target: documentKeySchema.optional(),
    id: z.string().min(1).max(200).optional(),
    work: workKeySchema.optional(),
    detail: z.literal("status").optional(),
    tool: z.string().optional(),
  }),
  z.strictObject({
    kind: z.literal("field-options"),
    target: documentKeySchema,
    key: z.string().min(1),
    context: z.record(z.string(), z.string()).optional(),
  }),
  z.strictObject({ kind: z.literal("inventory") }),
  z.strictObject({ kind: z.literal("shell") }),
  z.strictObject({ kind: z.literal("world") }),
  z.strictObject({ kind: z.literal("host-status") }),
  z.strictObject({
    kind: z.literal("capabilities"),
    doc: z.string().min(1).optional(),
    session: z.string().min(1).optional(),
    changesOnly: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal("ops-catalog"),
    session: z.string().min(1).optional(),
    document: documentKeySchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("schedule-reading"),
    target: documentKeySchema.optional(),
    subject: z.enum(["catalog", "work", "history", "saved"]),
    id: z.string().min(1).optional(),
  }),
]);

export interface ProductReadings {}
export type ReadingRequest =
  | z.infer<typeof readingRequestSchema>
  | ProductReadings[keyof ProductReadings];

export const readingKey = (request: ReadingRequest): string => {
  if (request.kind === "work") {
    const { kind: _kind, admission: _admission, ...scope } = request;
    return canonicalRouteInput(["work", workKey(scope)]);
  }
  return canonicalRouteInput(request);
};

export type ActionReadingKey =
  | "snapshot"
  | "receipts"
  | "pods"
  | "family"
  | "families"
  | "parameter-links"
  | "schedules"
  | "sdk"
  | "machine";
