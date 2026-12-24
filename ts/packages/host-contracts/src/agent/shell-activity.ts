import { z } from "zod";
import { actionReceiptStateSchema } from "./action-receipts.ts";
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
export const peaTurnsSchema = z.array(
  z.object({
    thread: z.string().min(1),
    title: z.string(),
    parent: z.string().min(1).nullable(),
    model: z.string(),
    turn: z.string().min(1),
    ordinal: z.int().positive(),
    status: peaTurnStatus,
    requestedAt: ms,
    completedAt: ms.nullable(),
  }),
);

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
    source: z.literal("browser"),
    ...observation,
    through: ms,
    end: z.enum(["ended", "unknown"]),
    tab: z.string().min(1).max(128),
    url: z.string().min(1).max(1024),
    title: z.string().max(512),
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
  help: "shell.activity reads this machine's dated activity record: applications, window titles, documents and timings, no Revit needed. Read it to draft time entries. Pass fromMs inclusive and toMs exclusive in UTC Unix milliseconds. Repeat with after = next until null. Events run through asOfMs. A foreground event carries detail: what the Tray read out of that window, by field name, such as address, a browser's address without its query string. A field is missing when that application has no reader or it could not be read; never infer from its absence. Capture rows are spans while an application held the microphone or camera, in front or not, so a call is a capture row whatever the meeting vendor; app is the process name, or the package name for a Store app, and a dictation tool holds the microphone too. Time with a device held is not idle. Bluebeam rows are every attendee's Studio session actions as Bluebeam recorded them, on Bluebeam's clock; by.self marks this person's. Browser rows are tabs of an attached browser while they kept one address and title, without the query string; only tabs whose title a foreground window showed in the range are listed. A foreground browser window names its tab, so match titles to learn the address. Observed rows are whatever other sources wrote: from names the source, kind what the row is, title its label, and data the source's own fields, which differ by source; end unknown means the source said it was still going. coverage.observed lists each source with when it last wrote and how far back it says it copied, null when it never said. A source can be a Pod job, Pea or any local program, so weigh a row by its source. Pea rows are the turns of every Pea chat, subagents included: title is the chat's title now, at when the turn was asked for, through when it ended or asOfMs with end unknown while it runs, parent the chat it was forked or delegated from; coverage.pea says whether the chats could be read. Only attention rows partition time. Attention after coverage.trayCutoffMs is unknown. Exclude idle and locked, leave unknown and conflict gaps. Foreground never proves work. Refresh from the start on change.",
  input: z
    .strictObject({ ...range, after: cursor.optional() })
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
