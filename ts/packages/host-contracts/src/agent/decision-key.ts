import { Context, type Effect, type Option } from "effect";
import { z } from "zod";
import { subjectCodec, uniqueIdSchema, type UniqueId } from "./subject-code.ts";

export const decisionSetIdSchema = z
  .string()
  .regex(/^[0-9a-f]{32}$/, "a decision-set id is 32 lowercase hex digits, never a document path")
  .brand<"DecisionSetId">();
export type DecisionSetId = z.output<typeof decisionSetIdSchema>;

export const decisionSubjects = subjectCodec(z.literal(""));
type DecisionSubjectRef = ReturnType<typeof decisionSubjects.subjectOf>;
export const decisionSubjectSchema = z
  .string()
  .refine(
    (code) => {
      const ref = decisionSubjects.decode(code);
      return (
        ref.ok &&
        ref.value.source === undefined &&
        !ref.value.placement?.links.some((link) => link.includes("/"))
      );
    },
    {
      message:
        "not a canonical SubjectRef code relative to its decision set: no source, empty host, and each link is one link instance UniqueId (a nested link is one entry per level, never 'outer/inner')",
    },
  )
  .brand<"DecisionSubject">();
export type DecisionSubject = z.output<typeof decisionSubjectSchema>;
export const decisionSubject = (ref: DecisionSubjectRef): DecisionSubject =>
  decisionSubjectSchema.parse(decisionSubjects.subjectCode(ref));
export const linkedElement = (linkInstance: UniqueId, element: UniqueId): DecisionSubject =>
  decisionSubject({
    keyKind: "UniqueId",
    key: uniqueIdSchema.parse(element),
    placement: { host: "", links: [uniqueIdSchema.parse(linkInstance)] },
  });

const name = z.string().regex(/^[A-Za-z][A-Za-z0-9._-]*$/);
export const decisionKeySchema = z
  .strictObject({
    product: name,
    cell: name,
    ruling: name.optional(),
    subject: decisionSubjectSchema,
    pair: decisionSubjectSchema.optional(),
  })
  .refine((key) => key.pair === undefined || key.subject < key.pair, {
    message: "a pair is spelled once: subject sorts before pair, and they differ",
  });
export type DecisionKey = z.output<typeof decisionKeySchema>;
export const decisionKey = (key: z.input<typeof decisionKeySchema>): DecisionKey => {
  const [subject, pair] =
    key.pair !== undefined && key.pair < key.subject
      ? [key.pair, key.subject]
      : [key.subject, key.pair];
  return decisionKeySchema.parse({ ...key, subject, pair });
};
export const decisionKeyCode = ({ product, cell, ruling, subject, pair }: DecisionKey): string =>
  JSON.stringify([product, cell, ruling ?? null, subject, pair ?? null]);

export const personKeySchema = z.string().min(1).max(256).brand<"PersonKey">();
export type PersonKey = z.output<typeof personKeySchema>;
export const actorSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pea") }),
  z.strictObject({ kind: z.literal("person"), key: personKeySchema }),
]);
export type Actor = z.output<typeof actorSchema>;

export class LastPerson extends Context.Service<
  LastPerson,
  {
    readonly read: Effect.Effect<Option.Option<PersonKey>>;
    readonly first: Effect.Effect<Option.Option<PersonKey>>;
  }
>()("pe/LastPerson") {}
