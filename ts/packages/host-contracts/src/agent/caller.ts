import { z } from "zod";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";
import { canonicalRouteInput } from "./route-doc.ts";
import { pageKeySchema } from "./contribution.ts";

/* ── Caller identity (ADR 0017 D2) ───────────────────────────────────────────────────── */

/** How a human reached the host: a browser on loopback or the tailnet, or their own terminal. */
export const humanViaSchema = z.enum(["local", "tailnet", "lan", "ssh", "cli"]);
export type HumanVia = z.infer<typeof humanViaSchema>;

/**
 * Who is crossing. The host mints it from the transport and `x-pe-context`; it is never parsed
 * from a request body or a page header. The receipt's `caller`, `basis`, `destination` and `id`
 * together are the caller context ADR 0017 names (principal, thread, head revision, exact
 * destination, request id).
 */
export const callerRunRefSchema = z.strictObject({
  thread: z.string().min(1),
  turn: z.string().min(1),
  attempt: z.string().min(1).optional(),
});

/**
 * The run a Pea call belongs to, with the engine's own id for the tool call (Claude's tool use,
 * Codex's call id) when the engine sent one. The id names a call only inside its run: a transcript
 * tool item carries the same id, and it is the only join from a journal row to the call that made it.
 */
export const callerRunSchema = callerRunRefSchema.extend({
  engineCallId: z.string().min(1).optional(),
});

const peaCallerSchema = z.strictObject({
  kind: z.literal("pea"),
  context: z.string(),
  thread: z.string(),
  run: callerRunSchema.optional(),
  root: callerRunRefSchema.optional(),
});

export const callerSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("human"),
    via: humanViaSchema,
    login: z.string().optional(),
    device: z.string().optional(),
  }),
  // Pea carries the run and its causal root when the host has bound the call.
  peaCallerSchema,
  z.strictObject({
    kind: z.literal("external-mcp"),
    context: z.string(),
    label: z.string(),
    device: z.string().optional(),
  }),
  z.strictObject({
    kind: z.literal("page"),
    page: pageKeySchema,
    /** Server-stamped initiator of a registered pane press. The Page still owns admission. */
    initiator: peaCallerSchema.optional(),
    /**
     * Present only on a Page's own browser request: the load the host minted when it served that
     * document (ADR 0062 rule 7). Its document is the one in the served address, and the Page's
     * doors work on it alone; the load ends at `expiresAt` (epoch ms).
     */
    load: z
      .strictObject({
        id: z.uuid().optional(),
        document: documentKeySchema.nullable(),
        expiresAt: z.number(),
        view: z
          .strictObject({
            id: z.uuid(),
            surface: z.enum(["revit-strip", "revit-pane"]),
            session: z.string().min(1),
          })
          .optional(),
      })
      .optional(),
  }),
  // SDK claim token, scoped to its own shutdown/window doors.
  z.strictObject({ kind: z.literal("service"), service: z.string() }),
  // Reads only (D2).
  z.strictObject({ kind: z.literal("anonymous") }),
]);
export type Caller = z.infer<typeof callerSchema>;

/** Stable plan/journal ownership; turn credentials remain evidence and require separate run admission. */
export const sameCaller = (a: Caller | null | undefined, b: Caller | null | undefined): boolean =>
  !!a &&
  !!b &&
  a.kind === b.kind &&
  (a.kind === "pea" && b.kind === "pea"
    ? a.thread === b.thread
    : a.kind === "human" && b.kind === "human"
      ? a.via === b.via && a.login === b.login && a.device === b.device
      : canonicalRouteInput(a) === canonicalRouteInput(b));

/** Why a crossing was admitted; stored on the receipt and rechecked at every step begin (D4). */
export const basisSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("human") }),
  /** Document scope is rechecked at step begin; release must survive its own close. */
  z.strictObject({
    kind: z.literal("acquisition"),
    id: z.string(),
    scope: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("document"), lifetime: documentActTargetSchema }),
      z.strictObject({ kind: z.literal("process"), session: z.string() }),
      z.strictObject({ kind: z.literal("release") }),
    ]),
  }),
  z.strictObject({
    kind: z.literal("grant"),
    thread: z.string(),
    headRevision: z.number().int(),
    device: z.string().optional(),
    lifetime: documentActTargetSchema,
  }),
  /** The harness access switch was Full (ADR 0021): Pea writes any open document. */
  z.strictObject({
    kind: z.literal("full-access"),
    thread: z.string(),
    lifetime: documentActTargetSchema,
  }),
  z.strictObject({ kind: z.literal("empty-user-session"), session: z.string() }),
]);
export type Basis = z.infer<typeof basisSchema>;

export const refusalCodes = [
  "run.none",
  "run.closed",
  "consent.stopped",
  "context.missing",
  "device.unpaired",
  "device.revoked",
  "device.pairing",
  "identity.remote-administration",
  "context.unknown",
  "context.foreign-thread",
  "permission.undeclared",
  "human.only",
  "grant.required",
  "grant.revoked",
  "grant.context-cannot-hold",
  "acquisition.unproven",
  "acquisition.changed-after-handover",
  "lifecycle.ungranted-documents",
  "script.ungranted-documents",
  "stale-fence",
  "page.use-page-door",
  "page.other-document",
  "wrong-model",
] as const;
export type RefusalCode = (typeof refusalCodes)[number];
/** Request admission refuses before any door runs, with one of these or a `RefusalCode`. */
export const identityRefusalCodes = [
  "identity.path",
  "identity.host",
  "identity.origin",
  "identity.forged-proxy",
  "identity.missing-user",
  "identity.local-only",
  "runtime.owner-mismatch",
  "runtime.owner-missing",
] as const;
export type AdmissionRefusalCode = RefusalCode | (typeof identityRefusalCodes)[number];

/** Every door refuses with this shape: its own name, the reason, and what the person can do. */
export const refusalSchema = z.strictObject({
  code: z.enum(refusalCodes),
  door: z.string(),
  reason: z.string(),
  remedy: z.string().optional(),
  lifetime: documentActTargetSchema.optional(),
});
export type Refusal = z.infer<typeof refusalSchema>;

export const shellTimelineActorSchema = z.discriminatedUnion("kind", [
  callerSchema.options[0],
  callerSchema.options[1].omit({ context: true }),
  callerSchema.options[2].omit({ context: true }),
  callerSchema.options[3],
  callerSchema.options[4],
  callerSchema.options[5],
]);
export type ShellTimelineActor = z.infer<typeof shellTimelineActorSchema>;

export function shellTimelineActor(caller: z.infer<typeof callerSchema>): ShellTimelineActor {
  if (caller.kind === "pea") {
    const { context: _, ...actor } = caller;
    return actor;
  }
  if (caller.kind === "external-mcp") {
    const { context: _, ...actor } = caller;
    return actor;
  }
  return caller;
}
