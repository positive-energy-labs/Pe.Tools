import { z } from "zod";
import { authorSchema } from "../author.ts";
import { workCommand } from "../command.ts";
import type { RouteStateSpec } from "../route-state.ts";
import { subjectRefCodeSchema } from "../subject-ref.ts";
import { markSchema } from "./picture.ts";

export const FINDING_KINDS = {
  note: [],
  claim: ["yes", "no", "not-this"],
  check: ["pass", "fail"],
} as const;
type FindingKind = keyof typeof FINDING_KINDS;

export const FINDINGS_OWNER = "findings" as const;
export const FINDINGS_DOORS = {
  list: "findings.list",
  say: "findings.say",
  rule: "findings.rule",
  retract: "findings.retract",
} as const;

const stampSchema = z.strictObject({ by: authorSchema, at: z.iso.datetime() });

const base = {
  id: z.string().min(1),
  subject: subjectRefCodeSchema,
  text: z.string().min(1),
  said: stampSchema,
  mark: markSchema.optional(),
};
export const findingSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("note"), ...base }),
  z.strictObject({
    kind: z.literal("claim"),
    ...base,
    verdict: stampSchema.extend({ value: z.enum(FINDING_KINDS.claim) }).optional(),
  }),
  z.strictObject({
    kind: z.literal("check"),
    ...base,
    verdict: stampSchema.extend({ value: z.enum(FINDING_KINDS.check) }).optional(),
  }),
]);
export type Finding = z.output<typeof findingSchema>;

export const findingsWorkSchema = z.strictObject({
  findings: z.record(z.string(), findingSchema).default({}).meta({ title: "findings" }),
});

export const findingsWork = {
  route: FINDINGS_OWNER,
  title: "Findings",
  finds: ["notes", "comments", "flags", "issues", "checks", "review", "what did pea say"],
  description:
    "What Pea and people said about this document's subjects, with a ruling where the kind admits one",
  schema: findingsWorkSchema,
  schemaVersion: 2,
  scopeKind: "document",
  editable: [],
  authoredThrough: `${FINDINGS_DOORS.say} (or ${FINDINGS_DOORS.rule}, ${FINDINGS_DOORS.retract})`,
} satisfies RouteStateSpec<typeof findingsWorkSchema>;

const kindSchema = z.enum(Object.keys(FINDING_KINDS) as [FindingKind, ...FindingKind[]]);
export const admitsVerdict = (kind: FindingKind, verdict: string): boolean =>
  (FINDING_KINDS[kind] as readonly string[]).includes(verdict);

const sayInput = z
  .strictObject({
    subject: subjectRefCodeSchema,
    kind: kindSchema,
    text: z.string().min(1),
    mark: markSchema.optional(),
    verdict: z.string().optional(),
  })
  .refine((f) => f.verdict === undefined || admitsVerdict(f.kind, f.verdict), {
    path: ["verdict"],
    error: "a verdict must be one the finding's kind admits; a note admits none",
  });

export const findingsCommands = {
  [FINDINGS_DOORS.list]: workCommand(FINDINGS_OWNER, {
    catalogEffect: "Read",
    title: "List notes and checks on a model",
    finds: [
      "notes",
      "comments",
      "flags",
      "issues",
      "open items",
      "what was flagged",
      "review comments",
      "punch list",
    ],
    says: "List this document's findings, oldest first, optionally only those on one subject (a SubjectRef code). Each has who said it (said) and, once ruled, who ruled it (verdict).",
    needs: "project-document",
    effect: "query",
    input: z.strictObject({ subject: subjectRefCodeSchema.optional() }),
    dirties: [],
  }),
  [FINDINGS_DOORS.say]: workCommand(FINDINGS_OWNER, {
    catalogEffect: "WorkWrite",
    title: "Leave a note on an element",
    finds: [
      "leave a note",
      "add a note",
      "comment",
      "flag",
      "mark",
      "remember this",
      "tag for review",
      "needs sign off",
      "issue",
      "to do",
      "note on a duct",
      "note on equipment",
    ],
    says: "Say one finding on a subject of this document: a note, a claim (ruled yes, no or not-this) or a check (ruled pass or fail). The verdict is optional and may come later through findings.rule. Returns the id the host minted. Never changes Revit.",
    needs: "project-document",
    effect: "command",
    input: sayInput,
    dirties: [],
  }),
  [FINDINGS_DOORS.rule]: workCommand(FINDINGS_OWNER, {
    catalogEffect: "WorkWrite",
    title: "Answer a claim or check",
    finds: [
      "mark pass",
      "mark fail",
      "approve",
      "reject",
      "resolve an issue",
      "sign off",
      "answer a question on an element",
    ],
    says: "Rule on a claim or a check by id: value is one its kind admits, or null to withdraw the ruling. The statement and who said it stay as they were. Never changes Revit.",
    needs: "project-document",
    effect: "command",
    input: z.strictObject({ id: z.string().min(1), value: z.string().nullable() }),
    dirties: [],
  }),
  [FINDINGS_DOORS.retract]: workCommand(FINDINGS_OWNER, {
    catalogEffect: "WorkWrite",
    title: "Remove a note",
    finds: ["delete note", "remove comment", "retract", "take back a note", "clear flag"],
    says: "Remove one finding by id. Either author may retract any finding; it is one step and can be undone. Never changes Revit.",
    needs: "project-document",
    effect: "command",
    input: z.strictObject({ id: z.string().min(1) }),
    dirties: [],
  }),
} as const;
