import { z } from "zod";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";
import { canonicalRouteInput } from "./route-doc.ts";
import { pageKeySchema } from "./contribution.ts";
import { executionTargetSchema } from "./target.ts";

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
export const callerSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("human"),
    via: humanViaSchema,
    login: z.string().optional(),
    device: z.string().optional(),
  }),
  // Pea carries the run and its causal root when the host has bound the call.
  z.strictObject({
    kind: z.literal("pea"),
    context: z.string(),
    thread: z.string(),
    run: z.strictObject({ thread: z.string(), turn: z.string() }).optional(),
    root: z.strictObject({ thread: z.string(), turn: z.string() }).optional(),
  }),
  z.strictObject({
    kind: z.literal("external-mcp"),
    context: z.string(),
    label: z.string(),
    device: z.string().optional(),
  }),
  z.strictObject({ kind: z.literal("page"), page: pageKeySchema }),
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
  z.strictObject({
    kind: z.literal("person-pin"),
    page: pageKeySchema,
    boundBy: z.literal("human"),
    lifetime: documentActTargetSchema,
  }),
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
  "page.unbound",
  "page.binding-not-yours",
  "stale-fence",
  "page.use-page-door",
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

/**
 * D10: what one slot of a Page targets. `thread` follows that thread's targets (and writes the
 * documents a human added to it); `pinned` names one exact open lifetime; `none` writes nothing.
 */
export const pageChoiceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("thread"), thread: z.string().min(1) }),
  z.strictObject({ kind: z.literal("pinned"), key: documentKeySchema }),
  z.strictObject({ kind: z.literal("none") }),
]);
export type PageChoice = z.infer<typeof pageChoiceSchema>;

/**
 * A Page's binding record, host-written to `binding.json` in the Page's machine-state folder
 * (never in the Page's own folder: a binding names a thread, and a home holds no ids). Named slots let a
 * cross-document report bind several documents later; wave 1 builds and renders `default` only.
 * `boundBy` names who set each slot: a human's pin consents to the Page's writes on that
 * document (ADR 0043). A slot with no entry was not bound by a human.
 */
export const pageBindingSchema = z.strictObject({
  slots: z.object({ default: pageChoiceSchema }).catchall(pageChoiceSchema),
  boundBy: z.record(z.string(), z.enum(["human", "agent"])).default({}),
  pinLifetimes: z.record(z.string(), documentActTargetSchema).default({}),
});
export type PageBinding = z.infer<typeof pageBindingSchema>;
export const unboundPage: PageBinding = {
  slots: { default: { kind: "none" } },
  boundBy: {},
  pinLifetimes: {},
};

/** What a write from a Page's slot would do now, decided as its act door decides. */
export type PageWrite =
  | { kind: "human" }
  | { kind: "pea" }
  | { kind: "thread"; thread: string }
  | { kind: "read"; refusal: Refusal };
/** `GET /pages/<slug>/target`: one slot, resolved against the live Revits. Never a guess. */
export const pageTargetReadingSchema = z.object({
  page: z.string(),
  slot: z.literal("default"),
  binding: pageChoiceSchema,
  resolution: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("refused"), reason: z.literal("wrong-model"), message: z.string() }),
    z.object({ kind: z.literal("resolved"), target: executionTargetSchema }),
    z.object({ kind: z.literal("checking") }),
    z.object({ kind: z.literal("failed"), message: z.string() }),
    z.object({
      kind: z.literal("choose"),
      reason: z.enum([
        "missing",
        "several-targets",
        "session-gone",
        "document-closed",
        "wrong-document-kind",
        "ambiguous",
      ]),
    }),
  ]),
  document: z.object({ key: documentKeySchema, title: z.string() }).nullable(),
  write: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("human") }),
      z.object({ kind: z.literal("pea") }),
      z.object({ kind: z.literal("thread"), thread: z.string() }),
      z.object({ kind: z.literal("read"), refusal: refusalSchema }),
    ])
    .nullable(),
});
export type PageTargetReading = z.output<typeof pageTargetReadingSchema>;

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
