import { decisionSubjectSchema } from "../decision-key.ts";
import { documentKeySchema } from "../document-key.ts";
import {
  readingDeclarationSchema,
  readingNameSchema,
  readingValueSchema,
} from "../reading-handle.ts";
import { podMemberSchema, settingsRouteState } from "../settings.ts";
import { subjectRefCodeSchema } from "../subject-ref.ts";
import { effectDecoder } from "../../decoders.ts";
import {
  podListResponseSchema,
  podRunsResponseSchema,
  podMemberComposeResponseSchema,
} from "../../operation-types.ts";
import { contract } from "../handle.ts";
import { z } from "zod";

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
  ...goalFields,
  inputs: z.array(z.never()).readonly(),
});
export const roster = contract("pods.roster", {
  input: z.object({}),
  data: podsRosterValue,
  uses: [],
  subject: "None",
});
export const author = contract("pods.author", {
  input: podsArgs,
  data: podsValue,
  uses: [],
  subject: "None",
});

const readingRowsSchema = z.array(
  z.strictObject({
    subject: decisionSubjectSchema,
    label: z.string().min(1),
    values: z.record(z.string().min(1), readingValueSchema),
    facts: z.record(z.string(), z.json()).optional(),
  }),
);
export type ReadingRows = z.output<typeof readingRowsSchema>;
export const readingPublicationSchema = z.strictObject({
  name: readingNameSchema,
  document: documentKeySchema,
  rows: readingRowsSchema.nullable(),
});
export type ReadingPublication = z.output<typeof readingPublicationSchema>;
const readingAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    fields: readingDeclarationSchema.shape.fields,
    rows: readingRowsSchema,
  }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);
export type ReadingAnswer = z.output<typeof readingAnswerSchema>;
export const reading = contract("readings.value", {
  input: z.object({ name: readingNameSchema, document: documentKeySchema }),
  data: readingAnswerSchema,
  uses: [],
  subject: "None",
});
export const product = contract("pods.product", {
  input: z.object({ pod: z.string(), document: documentKeySchema.optional() }),
  data: z
    .object({
      cells: z.record(
        z.string(),
        z.object({
          per: z.enum(["subject", "route"]),
          label: z.string(),
          unit: z.string().optional(),
          record: z.boolean(),
          kind: z.enum(["number", "text", "enum", "value", "object", "options"]),
          choices: z.array(readingValueSchema.shape.value).optional(),
        }),
      ),
      publishes: z.record(
        readingNameSchema,
        readingDeclarationSchema.extend({ answer: readingAnswerSchema.optional() }),
      ),
      consumes: z.array(readingNameSchema).readonly(),
    })
    .nullable(),
  uses: [],
  subject: "None",
});
