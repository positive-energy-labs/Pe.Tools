import { z } from "zod";
import { callerRunRefSchema } from "./caller.ts";
import {
  documentActTargetSchema,
  documentBasisSchema,
  documentKeySchema,
  openFenceSchema,
} from "./document-key.ts";
import { workKeySchema } from "./route-state.ts";

const ms = z.int().nonnegative().max(8_640_000_000_000_000);
const range = { fromMs: ms, toMs: ms };
const version = z.string().regex(/^[a-f0-9]{64}$/);
const cursor = z.strictObject({ version, offset: z.int().positive() });
const processIdentity = { pid: z.int().positive(), processStartMs: ms };
const foreground = z.strictObject({
  kind: z.literal("foreground"),
  app: z.string().min(1).max(128),
  ...processIdentity,
});
const exclusions = [
  z.strictObject({ kind: z.literal("idle") }),
  z.strictObject({ kind: z.literal("locked") }),
] as const;
const observation = { at: ms, id: z.string().min(1) };
const fact = { at: ms, seq: z.int().positive() };
const receipt = { ...fact, id: z.string().min(1), revision: z.int().positive() };

// Only the attention partition carries additive time. Tray rows are the original evidence
// (including points) and can overlap. A clip never changes the observer's end verdict.
const row = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("tray"),
    ...observation,
    session: z.uuid(),
    through: ms,
    end: z.enum(["ended", "unknown"]),
    clip: z.strictObject(range),
    event: z.discriminatedUnion("kind", [foreground, ...exclusions]),
  }),
  z.strictObject({
    source: z.literal("attention"),
    at: ms,
    through: ms,
    event: z.discriminatedUnion("kind", [
      foreground,
      ...exclusions,
      z.strictObject({ kind: z.literal("unknown") }),
      z.strictObject({ kind: z.literal("conflict") }),
    ]),
  }),
  z.strictObject({
    source: z.literal("revit"),
    ...observation,
    ...processIdentity,
    target: documentActTargetSchema,
    event: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("active") }),
      z.strictObject({ kind: z.literal("view"), viewId: z.string().regex(/^[0-9]{1,19}$/) }),
    ]),
  }),
  z.strictObject({
    source: z.literal("document"),
    ...fact,
    action: z.enum(["document-opened", "document-moved", "document-closed"]),
    lifetime: z.string(),
    document: documentKeySchema,
    next: documentKeySchema.nullable(),
  }),
  z.strictObject({
    source: z.literal("save"),
    ...fact,
    document: documentKeySchema,
    fence: openFenceSchema,
    saveAs: z.boolean(),
  }),
  z.strictObject({
    source: z.literal("work"),
    ...fact,
    key: workKeySchema,
    revision: z.int().nonnegative(),
  }),
  z.strictObject({
    source: z.literal("action"),
    ...receipt,
    run: callerRunRefSchema.nullable(),
    state: z.enum(["running", "succeeded", "failed", "incomplete", "unknown", "cancelled"]),
    document: documentKeySchema.nullable(),
    fence: openFenceSchema.nullable(),
  }),
  z.strictObject({
    source: z.literal("document-read"),
    ...receipt,
    run: callerRunRefSchema,
    target: documentActTargetSchema,
  }),
  z.strictObject({
    source: z.literal("machine"),
    ...receipt,
    event: z.enum(["app_boot", "revit_closing", "revit_process_exit", "revit_watch_failed"]),
    processSessionId: z.uuid().nullable(),
    exitCode: z.int().nullable(),
  }),
  z.strictObject({
    source: z.literal("sync"),
    at: ms,
    id: z.uuid(),
    document: documentKeySchema,
    status: z.enum(["succeeded", "cancelled", "failed"]),
    before: documentBasisSchema,
    after: documentBasisSchema,
    captureOutcome: z.enum(["captured", "no-change", "skipped", "failed", "unworkshared"]),
  }),
]);

export const shellActivity = {
  key: "shell.activity",
  help: "For today's or yesterday's time entries across apps and documents use shell.activity (verified local owner only, no Revit needed). Pass fromMs inclusive and toMs exclusive in UTC Unix milliseconds. Repeat with after = next until null. Only attention rows partition time. Exclude idle and locked, leave unknown and conflict gaps. Foreground is evidence, never inferred work. Refresh from the start on change.",
  input: z
    .strictObject({ ...range, after: cursor.optional() })
    .refine(({ fromMs, toMs }) => fromMs < toMs, "fromMs must precede toMs"),
  data: z.strictObject({
    ...range,
    version,
    next: cursor.nullable(),
    rows: z.array(row).max(100),
    coverage: z.strictObject({
      totalRows: z.int().positive(),
      activity: z.enum(["retained-only", "evicted"]),
      hostFacts: z.enum(["retained-only", "gap"]),
      sync: z.literal("imported-only"),
      peaRuns: z.literal("unavailable"),
      foregroundMs: ms,
      excludedMs: ms,
      unknownMs: ms,
      conflictMs: ms,
    }),
  }),
} as const;
