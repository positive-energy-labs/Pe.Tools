import { z } from "zod";
import { pageKeySchema } from "./contribution.ts";
import { documentActTargetSchema } from "./document-key.ts";

export const humanViaSchema = z.enum(["local", "tailnet", "lan", "ssh", "cli"]);
export const pairingIdSchema = z.string().regex(/^[0-9a-f]{64}$/);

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
    device: pairingIdSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("page"),
    page: pageKeySchema,
    initiator: peaCallerSchema.optional(),
  }),
  z.strictObject({ kind: z.literal("service"), service: z.string() }),
  z.strictObject({ kind: z.literal("anonymous") }),
]);
export type Caller = z.infer<typeof callerSchema>;

export const refusalCodes = [
  "run.none",
  "run.closed",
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
  if (caller.kind === "page") return { kind: "page", page: caller.page };
  return caller;
}
