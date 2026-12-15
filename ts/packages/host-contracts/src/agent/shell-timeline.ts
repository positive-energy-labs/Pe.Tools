import { z } from "zod";
import { callerRunRefSchema, shellTimelineActorSchema } from "./caller.ts";
import { documentKeySchema } from "./document-key.ts";
import { documentActions } from "./feed.ts";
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
]);
export type ShellTimelineTarget = z.infer<typeof targetSchema>;

const eventFields = {
  source: z.strictObject({
    owner: z.enum(["work", "thread", "receipt", "machine"]),
    id: z.string(),
    revision: z.number().int().nonnegative(),
  }),
  /** Unix time in milliseconds from the owner record. A Pea run's start. Display only; join by id. */
  at: z.number(),
  /** Document at the time of the event. */
  scope: shellTimelineArgsSchema,
  /** Null when the owner did not record a Caller for this event. */
  actor: shellTimelineActorSchema.nullable(),
  label: z.string(),
  detail: z.string().nullable(),
  target: targetSchema.nullable(),
};

const shellTimelineEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...eventFields,
    kind: z.literal("history-gap"),
    lane: z.literal("machine"),
    scope: z.strictObject({ machine: z.literal(true) }),
    source: eventFields.source.extend({ owner: z.literal("machine") }),
    actor: z.null(),
    target: z.null(),
  }),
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
      ...documentActions,
    ]),
    lane: z.enum(["work", "machine"]),
    ...eventFields,
  }),
  /** One Pea run as the session engine holds it: a span, read from the engine and never copied. */
  z.strictObject({
    kind: z.literal("pea-run"),
    lane: z.literal("pea"),
    /** The same `{thread, turn}` a receipt carries in `caller.run`. */
    run: callerRunRefSchema,
    phase: z.enum([...RunPhase.literals, "unknown"]),
    /** Null while the run is open or if its end is unknown. */
    endedAt: z.number().nullable(),
    ...eventFields,
  }),
]);
export type ShellTimelineEvent = z.infer<typeof shellTimelineEventSchema>;

export const shellTimelineSchema = z.strictObject({
  /** Oldest first in host order. Each reading replaces the previous bounded window. */
  events: z.array(shellTimelineEventSchema).max(SHELL_TIMELINE_LIMIT).readonly(),
});
export type ShellTimeline = z.infer<typeof shellTimelineSchema>;
