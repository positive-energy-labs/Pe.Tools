import { z } from "zod";
import { shellTimelineActorSchema } from "./caller.ts";
import { documentKeySchema } from "./document-key.ts";
import { workKeySchema } from "./route-state.ts";

export type { ShellTimelineActor } from "./caller.ts";

export const SHELL_TIMELINE_READ = "shell.timeline";
export const SHELL_TIMELINE_LIMIT = 500;

export const shellTimelineArgsSchema = z.strictObject({ document: documentKeySchema });
export type ShellTimelineArgs = z.infer<typeof shellTimelineArgsSchema>;

const targetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("work"),
    work: workKeySchema,
    revision: z.number().int().nonnegative(),
  }),
  z.strictObject({ kind: z.literal("thread"), thread: z.string() }),
  z.strictObject({ kind: z.literal("run"), id: z.string() }),
  z.strictObject({ kind: z.literal("document"), document: documentKeySchema }),
]);
export type ShellTimelineTarget = z.infer<typeof targetSchema>;

export const shellTimelineEventSchema = z.strictObject({
  kind: z.enum([
    "work-edit",
    "work-restore",
    "pea-prompt",
    "pea-start",
    "pea-wait",
    "pea-end",
    "pea-error",
    "pea-cancel",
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
  ]),
  lane: z.enum(["work", "pea", "machine"]),
  source: z.strictObject({
    owner: z.enum(["work", "thread", "receipt", "machine"]),
    id: z.string(),
    revision: z.number().int().nonnegative(),
  }),
  /** Unix time in milliseconds from the owner record. */
  at: z.number(),
  /** Document at the time of the event. */
  scope: shellTimelineArgsSchema,
  /** Null when the owner did not record a Caller for this event. */
  actor: shellTimelineActorSchema.nullable(),
  label: z.string(),
  detail: z.string().nullable(),
  target: targetSchema.nullable(),
});
export type ShellTimelineEvent = z.infer<typeof shellTimelineEventSchema>;

export const shellTimelineSchema = z.strictObject({
  /** Oldest first in host order. Each reading replaces the previous bounded window. */
  events: z.array(shellTimelineEventSchema).max(SHELL_TIMELINE_LIMIT).readonly(),
});
export type ShellTimeline = z.infer<typeof shellTimelineSchema>;
