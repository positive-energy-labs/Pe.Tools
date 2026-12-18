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
  /**
   * One synchronize attempt by its occurrence UUID. `after` is its exact basis: `space.query` replays a
   * new question there. `observations` are Space captures taken at exactly that basis, never by time.
   */
  z.strictObject({
    kind: z.literal("sync"),
    id: z.uuid(),
    after: documentBasisSchema,
    observations: z.array(z.string()),
  }),
  /** One immutable History point: `?at=<id>` views the document as it was sealed. */
  z.strictObject({ kind: z.literal("point"), id: z.string(), document: documentKeySchema }),
  /**
   * One alternative revision (the event's own: 0 for its fork, the adopted one for an adoption),
   * with the point it forked from, the crossing pins that revision keeps and what its own kept
   * evidence says. Evidence is never a decision: nobody recorded a rejection.
   */
  z.strictObject({
    kind: z.literal("alternative"),
    id: z.uuid(),
    revision: z.int().nonnegative(),
    basePointId: z.string(),
    adoption: adoptionRecordSchema.optional(),
    pins: z.array(z.uuid()),
    evidence: z.array(
      z.strictObject({
        /**
         * `blocked-crossing`: a kept pin observed its path blocked; `unreadable-input`: a kept pin
         * or Work of the revision cannot be read; `rehearsal`: the revision's standing rehearsal
         * (its confirmed run, else its newest), with Revit's state.
         */
        kind: z.enum(["blocked-crossing", "unreadable-input", "rehearsal"]),
        /** The pin id, Work address or rehearsal run it is about. */
        subject: z.string(),
        state: z.enum(["confirmed", "cancelled", "refused", "incident"]).nullable(),
        text: z.string(),
      }),
    ),
  }),
  /** One kept crossing pin (`/crossing?pin=<id>`) with the host's verdict and its placed subject. */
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
