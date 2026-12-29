import { routeStatePatchSchema, type RouteStatePatch } from "./draft.ts";
import type { Author } from "./author.ts";
import type { GraphJsonValue as JsonValue } from "./route-graph.ts";
import { z } from "zod";
import { editMetaSchema, type EditMeta } from "./edit-meta.ts";
import { shellTimelineActorSchema, type ShellTimelineActor } from "./caller.ts";
import type { DocumentKey } from "./document-key.ts";
import type { WorkKey } from "../work-key.ts";

export * from "../work-key.ts";

export interface RouteStateSpec<TSchema extends z.ZodType> {
  route: string;
  retired?: readonly string[];
  settingsOwners?: readonly string[];
  title: string;
  description: string;
  finds?: readonly string[];
  scopeKind: WorkKey["binding"];
  schema: TSchema;
  schemaVersion?: number;
  editable?: readonly import("./command.ts").WorkPath[];
  authoredThrough?: string;
}

export type RouteWriteAdmission = (
  doc: unknown,
  patches: readonly RouteStatePatch[],
  ctx: { scope: WorkKey; by: import("./route-doc.ts").WorkAuthor; prior: unknown },
) => Promise<import("./families.ts").FamiliesRefusal | null>;

export const workQuery = (key: WorkKey): { target: DocumentKey } | { file: string } =>
  key.binding === "document"
    ? { target: key.target }
    : { file: `${key.file.home}/${key.file.path}` };

export type { RouteStatePatch } from "./draft.ts";

const historyMetaSchema: z.ZodType<JsonValue> = z.json();
const historyMetaRefusalCodes = ["invalid_meta", "meta_too_large"] as const;
export type HistoryMetaRefusalCode = (typeof historyMetaRefusalCodes)[number];

export const workWriteSchema = z.object({
  asked: z.literal(true).optional(),
  causalParent: z.string().min(1).optional(),
  label: z.string().trim().min(1).optional(),
  meta: historyMetaSchema.optional(),
  patches: z.array(routeStatePatchSchema),
  expectedRevision: z.number().int().nonnegative(),
  press: z.string().min(1).nullable(),
  kind: z.enum(["apply", "restore"]).default("apply"),
  restoreOf: z.number().int().positive().optional(),
});
export type WorkWriteAck = {
  key: WorkKey;
  kind: "apply" | "restore" | "publish";
  by: Author | "unknown";
  author: string | null;
  actor: ShellTimelineActor | null;
  surface?: EditMeta["surface"];
  press: string | null;
  label?: string;
  meta?: JsonValue;
  restoreOf?: number;
  receiptId?: string;
  base: number;
  revision: number;
  patches: RouteStatePatch[];
  inverse: RouteStatePatch[];
  at: number;
};

export const workEditRecordSchema = z.object({
  kind: z.enum(["apply", "restore", "publish", "retire"]),
  actor: z.lazy(() => shellTimelineActorSchema),
  surface: editMetaSchema.shape.surface.optional(),
  at: z.number().int(),
  changes: z.array(
    z.object({
      path: z.array(z.union([z.string(), z.number()])),
      created: z.number().int().positive().optional(),
      before: z.unknown().optional(),
      after: z.unknown().optional(),
    }),
  ),
  press: z.string().min(1).nullable().optional(),
  label: z.string().trim().min(1).optional(),
  meta: historyMetaSchema.optional(),
  receipt: z.string().min(1).optional(),
  continues: z.literal(true).optional(),
  restores: z.number().int().positive().optional(),
  undone: z.literal(true).optional(),
  consumedBy: z.string().min(1).optional(),
});
export type WorkEditRecord = z.infer<typeof workEditRecordSchema>;
export interface WorkEdit {
  readonly author: string | null;
  readonly revision: number;
  readonly base: number;
  readonly record: WorkEditRecord;
}

export type { RouteWriteKind } from "./route-doc.ts";

export const workProblemSchema = z.object({
  path: z.array(z.union([z.string(), z.number()])).readonly(),
  message: z.string(),
  stored: z.unknown().optional(),
});
export type WorkProblem = z.output<typeof workProblemSchema>;

export type RouteStateWriteResult =
  | {
      ok: true;
      revision: number;
      handle: import("./command.ts").WorkHandle;
      doc?: unknown;
      problems: readonly WorkProblem[];
      result?: unknown;
      write: WorkWriteAck;
    }
  | import("./route-doc.ts").RouteRefusal
  | {
      ok: false;
      kind: "refused";
      code: HistoryMetaRefusalCode;
      error: string;
      hint: string;
    }
  | (import("./families.ts").FamiliesRefusal & { revision?: number });

export const refusalText = (refused: Extract<RouteStateWriteResult, { ok: false }>): string =>
  "agentHint" in refused ? refused.agentHint : refused.error;

export function message(error: unknown): string {
  if (error instanceof z.ZodError)
    return error.issues
      .map((issue) => {
        const at = issue.path.length ? issue.path.join(".") : "(root)";
        if (issue.code === "unrecognized_keys")
          return /^Unrecognized keys?:/.test(issue.message)
            ? `${at} has unknown field ${issue.keys.join(", ")}`
            : issue.message;
        return issue.code === "invalid_type" && /received undefined/.test(issue.message)
          ? `${at} is missing`
          : `${at}: ${issue.message}`;
      })
      .join("; ");
  return error instanceof Error ? error.message : String(error);
}

export { isRecord } from "./route-doc.ts";
