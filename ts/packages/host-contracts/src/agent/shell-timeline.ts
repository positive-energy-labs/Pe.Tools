import { z } from "zod";
import { shellTimelineActorSchema } from "./caller.ts";
import { adoptionRecordSchema } from "./design-alternatives.ts";
import { documentBasisSchema, documentKeySchema } from "./document-key.ts";
import { workKeySchema } from "./route-state.ts";

export type { ShellTimelineActor } from "./caller.ts";

export const SHELL_TIMELINE_READ = "shell.timeline";
export const SHELL_TIMELINE_LIMIT = 500;

export const shellTimelineArgsSchema = z.strictObject({ document: documentKeySchema });

const targetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("work"),
    work: workKeySchema,
    revision: z.number().int().nonnegative(),
  }),
  z.strictObject({ kind: z.literal("run"), id: z.string() }),
  z.strictObject({ kind: z.literal("document"), document: documentKeySchema }),
  z.strictObject({
    kind: z.literal("sync"),
    id: z.uuid(),
    after: documentBasisSchema,
    observations: z.array(z.string()),
  }),
  z.strictObject({ kind: z.literal("point"), id: z.string(), document: documentKeySchema }),
  z.strictObject({
    kind: z.literal("alternative"),
    id: z.uuid(),
    revision: z.int().nonnegative(),
    basePointId: z.string(),
    adoption: adoptionRecordSchema.optional(),
    pins: z.array(z.uuid()),
    evidence: z.array(
      z.strictObject({
        kind: z.enum(["blocked-crossing", "unreadable-input", "rehearsal"]),
        subject: z.string(),
        state: z.enum(["confirmed", "cancelled", "refused", "incident"]).nullable(),
        text: z.string(),
      }),
    ),
  }),
  z.strictObject({
    kind: z.literal("pin"),
    id: z.uuid(),
    verdict: z.enum(["full-clear", "full-blocked", "sampled-gap", "unknown"]),
    subject: z.string(),
  }),
]);
export type ShellTimelineTarget = z.infer<typeof targetSchema>;

const shellTimelineEventSchema = z.strictObject({
  source: z.strictObject({
    owner: z.enum(["work", "receipt", "machine", "history", "design"]),
    id: z.string(),
    revision: z.number().int().nonnegative(),
  }),
  at: z.number(),
  scope: shellTimelineArgsSchema,
  actor: shellTimelineActorSchema.nullable(),
  label: z.string(),
  detail: z.string().nullable(),
  target: targetSchema.nullable(),
  kind: z.enum([
    "work-edit",
    "work-restore",
    "run-start",
    "run-succeeded",
    "run-failed",
    "run-cancelled",
    "run-unknown",
    "run-incomplete",
    "document-opened",
    "document-closed",
    "document-moved",
    "document-sync",
    "history-point",
    "alternative-fork",
    "alternative-adopted",
    "crossing-pin",
  ]),
  lane: z.enum(["work", "machine"]),
});
export type ShellTimelineEvent = z.infer<typeof shellTimelineEventSchema>;

export const shellTimelineSchema = z.strictObject({
  events: z.array(shellTimelineEventSchema).max(SHELL_TIMELINE_LIMIT).readonly(),
  syncGap: z.string().nullable(),
});
export type ShellTimeline = z.infer<typeof shellTimelineSchema>;

export const shellTimeline = {
  key: SHELL_TIMELINE_READ,
  help: "shell.timeline reads one document's own history, Revit open or closed: its latest 500 events, oldest first. Pass document, a documentKey from pe_find or a shell.activity row. Rows are opens, closes, syncs (label says who synchronized), commands run on it (label is the command; op:action.read takes target.id), Work edits, History points and alternatives. A document-sync row's target.id is the occurrence id op:document.sync.compare and op:document.sync.impact take. syncGap gives the reason when there are no sync rows. Saves are in shell.activity.",
  input: shellTimelineArgsSchema,
} as const;
