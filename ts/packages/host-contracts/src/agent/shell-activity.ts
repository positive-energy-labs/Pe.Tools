import { z } from "zod";
import { actionReceiptStateSchema } from "./action-receipts.ts";
import { callerRunRefSchema } from "./caller.ts";
import {
  documentActTargetSchema,
  documentBasisSchema,
  documentKeySchema,
  openFenceSchema,
} from "./document-key.ts";
import { receiptProcessSchema } from "./receipts.ts";
import { workKeySchema } from "./route-state.ts";

const ms = z.int().nonnegative().max(8_640_000_000_000_000);
const range = { fromMs: ms, toMs: ms };
const version = z.string().regex(/^[a-f0-9]{64}$/);
const cursor = z
  .strictObject({ version, asOfMs: ms, trayCutoffMs: ms, offset: z.int().positive() })
  .refine(
    ({ trayCutoffMs, asOfMs }) => trayCutoffMs <= asOfMs,
    "Tray cutoff exceeds observation time",
  );
export const activityLifetimeSchema = z.tuple([
  openFenceSchema.unwrap().shape.incarnationId,
  openFenceSchema.unwrap().shape.openId,
]);
const processIdentity = { pid: z.int().positive(), processStartMs: ms };
const app = z.string().min(1).max(128);
const foreground = z.strictObject({
  kind: z.literal("foreground"),
  app,
  title: z.string().max(512),
  detail: z.record(z.string().regex(/^[a-z][a-z0-9]{0,31}$/), z.string().min(1).max(512)),
  ...processIdentity,
});
const exclusions = [
  z.strictObject({ kind: z.literal("idle") }),
  z.strictObject({ kind: z.literal("locked") }),
] as const;
const observation = { at: ms, id: z.string().min(1) };
const fact = { at: ms, seq: z.int().positive() };
const receipt = { ...fact, id: z.string().min(1), revision: z.int().positive() };

const observedFrom = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const observed = {
  ...observation,
  id: z.string().min(1).max(256),
  kind: z.string().min(1).max(64),
  title: z.string().max(512),
  data: z.record(z.string().min(1).max(64), z.json()),
};
export const activityObserveSchema = z.strictObject({
  from: observedFrom,
  rows: z
    .array(
      z
        .strictObject({ ...observed, through: ms.nullable() })
        .refine(({ at, through }) => through === null || through >= at, "through precedes at")
        .refine((row) => JSON.stringify(row).length <= 4000, "Row exceeds 4000 characters"),
    )
    .max(2000),
  covered: z.strictObject({ fromMs: ms }).optional(),
  nextWithinMs: z.int().positive().max(86_400_000).optional(),
});
export const activityObservedSchema = z.strictObject({ stored: z.int().nonnegative() });

const peaTurnStatus = z.enum([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

const row = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("observed"),
    from: observedFrom,
    ...observed,
    through: ms,
    end: z.enum(["ended", "unknown"]),
  }),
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
    source: z.literal("capture"),
    ...observation,
    through: ms,
    end: z.enum(["ended", "unknown"]),
    device: z.enum(["microphone", "camera"]),
    app,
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
    source: z.literal("bluebeam"),
    ...observation,
    session: z.string().min(1).max(64),
    by: z.strictObject({ name: z.string().min(1).max(128).nullable(), self: z.boolean() }),
    text: z.string().max(512),
    markup: z.string().min(1).max(64).nullable(),
    document: z
      .strictObject({ id: z.int().positive(), name: z.string().min(1).max(512).nullable() })
      .nullable(),
    page: z.int().positive().nullable(),
  }),
  z.strictObject({
    source: z.literal("pea"),
    at: ms,
    through: ms,
    end: z.enum(["ended", "unknown"]),
    run: z.strictObject({ thread: z.string().min(1), turn: z.string().min(1) }),
    ordinal: z.int().positive(),
    title: z.string().max(512),
    status: peaTurnStatus,
    model: z.string().max(128),
    parent: z.string().min(1).nullable(),
  }),
  z.strictObject({
    source: z.literal("document"),
    ...fact,
    action: z.enum(["document-opened", "document-moved", "document-closed"]),
    lifetime: activityLifetimeSchema,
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
    key: z.string(),
    label: z.string().max(128).nullable(),
    run: callerRunRefSchema.nullable(),
    state: actionReceiptStateSchema,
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
    processSessionId: receiptProcessSchema.nullable(),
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
  help: "shell.activity reads what happened on this computer and when: windows in front, documents opened, saved and synced, what Pea did, Revit exits, calls, meetings. No Revit needed. Use it to reconstruct a moment or a day, find the last save or sync, say what Pea changed, or draft time entries. Pass UTC ms fromMs (inclusive) and toMs (exclusive); sources keeps only those rows; newestFirst reverses. Page with the same arguments and after = next until null. Action rows name the command (key, label), run is set when Pea ran it, and op:action.read takes their id. A sync row's id is the occurrence id op:document.sync.compare takes. Machine rows are Pe.Tools starts and Revit exits. Foreground detail (browser address without query, Bluebeam/Word page, Excel sheet) is unreadable when missing; never infer it. Capture rows are mic/camera use, not idle. Bluebeam rows are Studio session actions on Bluebeam's clock (by.self marks this person). Observed rows come from Pod jobs and programs (end unknown = still going); weigh by source, and coverage.observed says when each last wrote. Only attention rows partition time; after coverage.trayCutoffMs is unknown. Exclude idle/locked, leave unknown/conflict gaps. Foreground never proves work.",
  input: z
    .strictObject({
      ...range,
      newestFirst: z.boolean().optional(),
      sources: z
        .array(z.enum(row.options.map(({ shape }) => shape.source.value)))
        .min(1)
        .optional(),
      after: cursor.meta({ copied: true, description: "next of the previous page" }).optional(),
    })
    .refine(({ fromMs, toMs }) => fromMs < toMs, "fromMs must precede toMs"),
  data: z.strictObject({
    ...range,
    asOfMs: ms,
    version,
    next: cursor.nullable(),
    rows: z.array(row).max(100),
    coverage: z.strictObject({
      trayCutoffMs: ms,
      totalRows: z.int().nonnegative(),
      truncated: z.boolean(),
      activity: z.enum(["retained-only", "evicted"]),
      hostFacts: z.enum(["retained-only", "gap"]),
      skippedSyncs: z.int().nonnegative(),
      bluebeam: z.enum(["absent", "read", "unreadable"]),
      pea: z.enum(["absent", "read", "unreadable"]),
      observed: z
        .array(z.strictObject({ from: observedFrom, syncedMs: ms, fromMs: ms.nullable() }))
        .max(200),
      foregroundMs: ms,
      excludedMs: ms,
      unknownMs: ms,
      conflictMs: ms,
    }),
  }),
} as const;
