import { z } from "zod";
import { callerRunRefSchema, shellTimelineActorSchema } from "./caller.ts";
import { adoptionRecordSchema } from "./design-alternatives.ts";
import { documentBasisSchema, documentKeySchema } from "./document-key.ts";
import { RunPhase } from "./pea-session.ts";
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
  z.strictObject({ kind: z.literal("thread"), thread: z.string() }),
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

const eventFields = {
  source: z.strictObject({
    owner: z.enum(["work", "thread", "receipt", "machine", "history", "design"]),
    id: z.string(),
    revision: z.number().int().nonnegative(),
  }),
  at: z.number(),
  scope: shellTimelineArgsSchema,
  actor: shellTimelineActorSchema.nullable(),
  label: z.string(),
  detail: z.string().nullable(),
  target: targetSchema.nullable(),
};

const shellTimelineEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.enum([
      "work-edit",
      "work-restore",
      "run-start",
      "run-held",
      "run-resumed",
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
    ...eventFields,
  }),
  z.strictObject({
    kind: z.literal("pea-run"),
    lane: z.literal("pea"),
    run: callerRunRefSchema,
    phase: z.enum([...RunPhase.literals, "unknown"]),
    endedAt: z.number().nullable(),
    ...eventFields,
  }),
]);
export type ShellTimelineEvent = z.infer<typeof shellTimelineEventSchema>;

export const shellTimelineSchema = z.strictObject({
  events: z.array(shellTimelineEventSchema).max(SHELL_TIMELINE_LIMIT).readonly(),
});
export type ShellTimeline = z.infer<typeof shellTimelineSchema>;
