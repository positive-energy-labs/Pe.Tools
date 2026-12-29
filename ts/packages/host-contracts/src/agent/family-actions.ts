import { z } from "zod";
import type { Command } from "./command.ts";
import { workHandleSchema } from "./command.ts";
import { documentActTargetSchema, type DocumentActTarget } from "./document-key.ts";
import {
  diagnosticSchema,
  familiesObservationSummarySchema,
  familyExecutionOptionsSchema,
  ffPlanEntrySchema,
  ffReceiptSchema,
  type FfPlanEntry,
} from "./families.ts";
import { parsedDocViewSchema } from "./grounded-doc.ts";
import { nativeProcessSchema } from "./native-process.ts";
import { parameterLinksReadingSchema } from "./parameter-links.ts";
import { workKeySchema } from "./route-state.ts";
import { podDraftSourceSchema, podMemberSchema, podMemberSourceSchema } from "./settings.ts";

const familyNativeApplyResultSchema = z.looseObject({
  receipts: z.array(ffReceiptSchema.loose()),
  diagnostics: z.array(diagnosticSchema.loose()),
  receiptPath: z.string().nullish(),
  reason: z.string().nullish(),
});
const familyApplyOutcomeSchema = z.object({
  executionContext: documentActTargetSchema,
  native: familyNativeApplyResultSchema,
  readback: z.object({ id: z.string() }).optional(),
  readbackError: z.string().optional(),
});
type FamilyApplyOutcome = z.infer<typeof familyApplyOutcomeSchema>;
const leftOut = z.array(z.object({ familyName: z.string(), reason: z.string() })).optional();
export type FamilyApplyResult = (FamilyApplyOutcome | { results: FamilyApplyOutcome[] }) & {
  leftOut?: z.infer<typeof leftOut>;
};
export const familyApplyResultSchema: z.ZodType<FamilyApplyResult> = z.union([
  familyApplyOutcomeSchema.extend({ leftOut }),
  z.object({ results: z.array(familyApplyOutcomeSchema), leftOut }),
]);
export interface FamilyPlanResult {
  id: string;
  executionContext: DocumentActTarget;
  plan: FfPlanEntry | FfPlanEntry[];
  included: Record<string, string>;
  excluded?: unknown[];
  orphaned?: string[];
  [key: string]: unknown;
}
export const familyPlanResultSchema: z.ZodType<FamilyPlanResult> = z.looseObject({
  id: z.string(),
  executionContext: documentActTargetSchema,
  plan: z.union([ffPlanEntrySchema, z.array(ffPlanEntrySchema)]),
  included: z.record(z.string(), z.string()),
  excluded: z.array(z.unknown()).optional(),
  orphaned: z.array(z.string()).optional(),
});

export const familyCaptureSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  key: workKeySchema,
  capturedAt: z.string(),
  provenance: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("live"),
      target: documentActTargetSchema,
      process: nativeProcessSchema.optional(),
    }),
    z.object({ kind: z.literal("file") }),
  ]),
  reading: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("parameter-links"), value: parameterLinksReadingSchema }),
    z.object({
      kind: z.literal("spec"),
      value: parsedDocViewSchema,
    }),
  ]),
});
export type FamilyCapture = z.infer<typeof familyCaptureSchema>;
export const FAMILY_MEMBER_DIR = "settings/family/";
const planSourceSchema = z.union([podMemberSourceSchema.strict(), podDraftSourceSchema.strict()]);
const applySourceSchema = z.strictObject({
  source: planSourceSchema,
  familyNames: z.array(z.string()).optional(),
  executionOptions: familyExecutionOptionsSchema.optional(),
});
const applyInputSchema = z
  .object({
    source: planSourceSchema.optional(),
    sources: z.array(applySourceSchema).min(1).optional(),
    include: z.union([z.literal("all"), z.array(z.string()).min(1)]).default("all"),
    plan: z.string().min(1).optional(),
  })
  .refine(
    (input) =>
      [input.source, input.sources, input.plan].filter((value) => value !== undefined).length <= 1,
    "Choose one source, source batch, preview, or the reviewed Work",
  );
export const familyActions = {
  "families.read": {
    catalogEffect: "SessionWrite",
    native: ["revit.matrix.loaded-families"],
    title: "Audit loaded families and their parameters",
    finds: [
      "audit families",
      "check families",
      "family parameters",
      "loaded families",
      "family types",
      "which families",
      "missing parameters",
      "family standards",
    ],
    says: "Audit the selected Families Work scope in the exact document, then bind its completed observation at the reviewed Work revision.",
    dirties: ["families"],
    needs: "project-document",
    effect: "command",
    input: z.strictObject({ work: workHandleSchema, readId: z.uuid() }),
    result: familiesObservationSummarySchema,
  },
  "families.cancel-read": {
    catalogEffect: "SessionWrite",
    native: ["op.cancel"],
    title: "Stop a running family audit",
    finds: ["cancel family read", "stop family audit"],
    says: "Cancel this exact running Families read in the selected document.",
    dirties: [],
    needs: "project-document",
    effect: "command",
    input: z.strictObject({ readId: z.uuid() }),
    result: z.strictObject({ cancelled: z.literal(true) }),
  },
  "settings.observe": {
    catalogEffect: "SessionWrite",
    autoAdopt: true,
    title: "Take a saved file as the shared starting point",
    finds: ["reload from disk", "file changed", "start from saved"],
    says: "Adopt verified saved member bytes as the shared Work baseline; replacing pending edits requires explicit intent.",
    needs: "nothing",
    effect: "command",
    dirties: [],
    input: z.object({
      member: podMemberSchema,
      sha256: z.string().optional(),
      replaceEdits: z.boolean().default(false),
    }),
  },
  "settings.write": {
    catalogEffect: "SessionWrite",
    title: "Save reviewed edits to a file",
    finds: ["save the file", "save as new", "write the file"],
    says: "Save the reviewed Work to its source member, or create a new member at an explicit destination.",
    needs: "nothing",
    effect: "command",
    dirties: ["pods"],
    input: z.strictObject({ destination: podMemberSchema.optional() }),
  },
  "families.capture": {
    catalogEffect: "SessionWrite",
    title: "Save loaded families as specs",
    finds: [
      "capture families",
      "export family",
      "family to spec",
      "save family definition",
      "copy a family",
    ],
    says: "Capture loaded families as new spec members in the route's pod, one member per family; returns the members and what the capture saw per family.",
    needs: "project-document",
    effect: "command",
    dirties: ["pods"],
    input: z.object({ pod: z.string().min(1), familyIds: z.array(z.number().int()).min(1) }),
  },
  "families.plan": {
    title: "Preview family parameter edits",
    finds: ["preview family changes", "what would change in families", "plan family edits"],
    says: "Preview all reviewed Families drafts or an exact supplied source within the reviewed scope. Seal the sources and return their plans; change nothing.",
    needs: "project-document",
    effect: "query",
    dirties: [],
    input: z
      .object({
        source: planSourceSchema.optional(),
        familyNames: z.array(z.string().min(1)).nonempty().optional(),
        executionOptions: familyExecutionOptionsSchema.optional(),
      })
      .strict()
      .refine(
        ({ source, familyNames, executionOptions }) => source ?? !(familyNames ?? executionOptions),
        "familyNames and executionOptions need a source beside them",
      ),
    result: familyPlanResultSchema,
  },
  "families.apply": {
    title: "Write family parameter edits to Revit",
    finds: [
      "apply family changes",
      "write family parameters",
      "update families",
      "change family types",
      "push family edits",
      "rename parameters",
      "clean up parameter names",
      "match the cut sheet",
      "wider",
      "change a dimension",
      "swap a parameter",
      "add a parameter",
      "add a parameter to every family",
    ],
    says: "Plan and apply all reviewed Families drafts in one command, or apply an optional preview's sealed intent. Preserve per-family outcomes and retire only successful unchanged consumed edits.",
    needs: "project-document",
    effect: "command",
    dirties: ["families", "pods"],
    choice: "request",
    input: applyInputSchema,
    result: familyApplyResultSchema,
  },
  "families.save-draft": {
    catalogEffect: "SessionWrite",
    title: "Save edited families as new specs",
    finds: ["save family draft", "keep family edits", "save as new family spec"],
    says: "Compose the edited family drafts from reviewed Work and save each as a new Pod member.",
    needs: "nothing",
    effect: "command",
    dirties: ["pods"],
    input: z.object({ pod: z.string().min(1) }),
    result: z.object({
      saved: z.number().int().nonnegative(),
      members: z.array(podMemberSourceSchema),
    }),
  },
} as const;
export const familyReadingRoute = "family.readings";
export const savedFamilyRead = "family.saved";
export const familyReads = {
  [savedFamilyRead]: {
    via: { route: "family.readings" },
    catalogEffect: "Read",
    title: "Reopen a saved family reading",
    finds: ["saved family reading", "old family audit", "past family reading"],
    says: "Read an immutable saved Family reading, including historical citation IDs, without Revit.",
    dirties: [],
    needs: "nothing",
    effect: "query",
    input: z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }),
  },
  "parameter-links.read": {
    via: { route: "family.readings" },
    catalogEffect: "Read",
    title: "Read parameter links",
    finds: [
      "parameter links",
      "which parameter drives which",
      "linked parameters",
      "parameter formulas",
      "mapping",
    ],
    says: "Read the stored parameter-link profile and runtime status, and optionally evaluate the authored draft, into a durable reading; writes nothing.",
    dirties: [],
    needs: "project-document",
    effect: "query",
    input: z.object({
      evaluate: z.boolean().default(false),
    }),
  },
} as const satisfies Record<string, Command>;
