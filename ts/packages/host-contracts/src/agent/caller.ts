import { z } from "zod";
import { pageKeySchema } from "./contribution.ts";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";
import { canonicalRouteInput } from "./route-doc.ts";

export const humanViaSchema = z.enum(["local", "tailnet", "lan", "ssh", "cli"]);

export const callerRunRefSchema = z.strictObject({
  thread: z.string().min(1),
  turn: z.string().min(1),
  attempt: z.string().min(1).optional(),
});

const callerRunSchema = callerRunRefSchema.extend({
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
    initiator: peaCallerSchema.optional(),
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
  z.strictObject({ kind: z.literal("service"), service: z.string() }),
  z.strictObject({ kind: z.literal("anonymous") }),
]);
export type Caller = z.infer<typeof callerSchema>;

export const sameCaller = (a: Caller | null | undefined, b: Caller | null | undefined): boolean =>
  !!a &&
  !!b &&
  a.kind === b.kind &&
  (a.kind === "pea" && b.kind === "pea"
    ? a.thread === b.thread
    : a.kind === "human" && b.kind === "human"
      ? a.via === b.via && a.login === b.login && a.device === b.device
      : canonicalRouteInput(a) === canonicalRouteInput(b));

export const basisSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("human") }),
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
  z.strictObject({
    kind: z.literal("full-access"),
    thread: z.string(),
    lifetime: documentActTargetSchema,
  }),
  z.strictObject({ kind: z.literal("empty-user-session"), session: z.string() }),
]);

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

export const refusalSchema = z.strictObject({
  code: z.enum(refusalCodes),
  door: z.string(),
  reason: z.string(),
  remedy: z.string().optional(),
  lifetime: documentActTargetSchema.optional(),
});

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
