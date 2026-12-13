import { podMemberSchema, settingsRouteState, type PodMember } from "@pe/host-contracts/agent";
import {
  decode,
  subjectCode,
  subjectRefCodeSchema,
  type SubjectRefCode,
} from "@pe/host-contracts/agent/subject-ref";
import { effectDecoder } from "@pe/host-contracts/decoders";
import {
  podListResponseSchema,
  podRunsResponseSchema,
  podMemberComposeResponseSchema,
} from "@pe/host-contracts/operation-types";
import { contract } from "@pe/host-contracts/agent/handle";
import { z } from "zod";

/** One unresolved or assumed item in the Pod's Goal (ADR 0035 rule 8). */
const closerSchema = z.strictObject({
  id: z.string().min(1),
  says: z.string().min(1),
  resolver: z.union([
    z.literal("person"),
    z.literal("pea"),
    z.strictObject({ op: z.string().min(1) }),
  ]),
  subject: subjectRefCodeSchema.optional(),
});
export type Closer = z.output<typeof closerSchema>;
const goalFields = {
  unresolved: z.array(closerSchema).readonly(),
  assumed: z.array(closerSchema).readonly(),
  next: closerSchema.nullable(),
  result: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("complete"), value: z.string() }),
    z.strictObject({
      kind: z.literal("estimate"),
      value: z.string().nullable(),
      sources: z.array(z.string()).readonly(),
    }),
  ]),
};

const podRowsSchema = effectDecoder(podListResponseSchema.fields.pods);
const podRunsSchema = effectDecoder(podRunsResponseSchema.fields.runs);
const memberReadSchema = z.object({
  member: podMemberSchema,
  content: z.string(),
  sha256: z.string(),
  schemaJson: z.string().optional(),
});
const compositionReadSchema = z.object({
  member: podMemberSchema,
  draft: z.string(),
  result: effectDecoder(podMemberComposeResponseSchema),
});

const podsArgs = z.object({
  pod: z.string(),
  path: z.string(),
  runs: z.enum(["member", "pod"]),
});
export const podsRosterValue = z.object({ pods: podRowsSchema });
export const podsValue = z.object({
  scope: podsArgs,
  member: memberReadSchema.nullable(),
  work: settingsRouteState.schema.nullable(),
  composition: compositionReadSchema.nullable(),
  draft: z.string(),
  schemaRef: z.string().nullable(),
  runs: podRunsSchema,
  // The member's Goal (ADR 0035 rule 8): what is left before a run can consume these bytes.
  ...goalFields,
  // The member's cells are the sheet's; the Goal carries none of its own.
  inputs: z.array(z.never()).readonly(),
});
export const podMemberOfPage = (page: { pod: string; path: string }) =>
  podMemberSchema.safeParse({ pod: page.pod, path: page.path }).data ?? null;
/** A Pod member as a subject: keyKind `name`, the tuple `[pod, path]` (ADR 0035 rule 2). */
export const podMemberCode = (member: PodMember): SubjectRefCode =>
  subjectCode({ keyKind: "name", key: [member.pod, member.path] });
/** The member a subject code names, or null for any other subject. */
export const podMemberOfCode = (code: string | undefined): PodMember | null => {
  const ref = code === undefined ? null : decode(code);
  if (!ref?.ok || ref.value.keyKind !== "name" || ref.value.key.length !== 2) return null;
  return podMemberSchema.safeParse({ pod: ref.value.key[0], path: ref.value.key[1] }).data ?? null;
};

/** The one declaration of each read this route serves: the pane and the host body both take it from here. */
export const roster = contract("pods.roster", {
  input: z.object({}),
  data: podsRosterValue,
  uses: [],
  subject: "None",
  // `pods` is keyed by name, but its schema is a decoded Effect schema the path check cannot see into: unkeyed.
});
export const author = contract("pods.author", {
  input: podsArgs,
  data: podsValue,
  uses: [],
  subject: "None",
});
