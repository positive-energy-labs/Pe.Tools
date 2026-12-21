import type { Author } from "./author.ts";
import type { GraphJsonValue as JsonValue } from "./route-graph.ts";
import { z } from "zod";
import { productPathNames } from "../contracts/product.ts";
import { shellTimelineActorSchema, type ShellTimelineActor } from "./caller.ts";
import { packageIdSchema, packageMemberPathSchema } from "./contribution.ts";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";

export interface RouteStateSpec<TSchema extends z.ZodType> {
  route: string;
  retired?: readonly string[];
  settingsOwners?: readonly string[];
  title: string;
  description: string;
  finds?: readonly string[];
  scopeKind: WorkScopeKind;
  schema: TSchema;
  schemaVersion?: number;
  editable?: readonly import("./command.ts").WorkPath[];
  validateEdit?: (next: unknown, prior: unknown, by: Author) => string | null;
  reconcileEdit?: (next: unknown, patches: readonly RouteStatePatch[]) => unknown;
  authoredThrough?: string;
}

export type RouteWriteAdmission = (
  doc: unknown,
  patches: readonly RouteStatePatch[],
  ctx: { scope: WorkKey; by: import("./route-doc.ts").WorkAuthor; prior: unknown },
) => Promise<import("./families.ts").FamiliesRefusal | null>;

const workRouteSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[^/:\s]+$/, "A Work route has no '/', ':' or whitespace");
const projectIdSchema = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9_-])?$/,
    "A project id is lowercase, not ending in '.'",
  );
export type FileHome = "user" | "firm" | `project:${string}` | `pod:${string}`;
const fileHomeSchema: z.ZodType<FileHome, string> = z
  .string()
  .refine(
    (home): home is FileHome =>
      home === "user" ||
      home === "firm" ||
      (home.startsWith("project:") && projectIdSchema.safeParse(home.slice(8)).success) ||
      (home.startsWith("pod:") && packageIdSchema.safeParse(home.slice(4)).success),
    "Expected user, firm, project:<id> or pod:<package id>",
  );
export const HOME_SETTINGS_FILE = new RegExp(
  `^${productPathNames.homeSettingsDirectoryName}/([^/]+)\\.json$`,
);
export const fileAddressSchema = z
  .strictObject({
    home: fileHomeSchema,
    path: packageMemberPathSchema,
  })
  .refine(({ home, path }) => home.startsWith("pod:") || HOME_SETTINGS_FILE.test(path), {
    message: `A user, firm or project home's file Work is its ${productPathNames.homeSettingsDirectoryName}/<owner>.json`,
    path: ["path"],
  });
export type FileAddress = z.output<typeof fileAddressSchema>;

export const fileWorkRoute = (file: Pick<FileAddress, "home">): FileWorkRoute =>
  file.home.startsWith("pod:") ? "pods" : "settings";
const FILE_WORK_ROUTES = ["pods", "settings"] as const;
type FileWorkRoute = (typeof FILE_WORK_ROUTES)[number];
export const isFileWorkRoute = (route: string): route is FileWorkRoute =>
  (FILE_WORK_ROUTES as readonly string[]).includes(route);

export const workKeySchema = z
  .discriminatedUnion("binding", [
    z.strictObject({
      binding: z.literal("document"),
      route: workRouteSchema,
      target: documentKeySchema,
    }),
    z.strictObject({
      binding: z.literal("file"),
      route: z.enum(FILE_WORK_ROUTES),
      file: fileAddressSchema,
    }),
  ])
  .refine(
    (key) =>
      key.binding === "document"
        ? !isFileWorkRoute(key.route)
        : key.route === fileWorkRoute(key.file),
    {
      message: "A file's Work route follows from its home; a document's is never a file route",
      path: ["route"],
    },
  );
export type WorkKey = z.infer<typeof workKeySchema>;
type WorkScopeKind = WorkKey["binding"];
type DocumentWorkKey = Extract<WorkKey, { binding: "document" }>;

export function bindWork(route: string, target: DocumentKey): DocumentWorkKey {
  if (isFileWorkRoute(route)) throw Error(`${route} Work binds a file, never a document`);
  return { binding: "document", route, target };
}
export const bindFile = (file: FileAddress): WorkKey => ({
  binding: "file",
  route: fileWorkRoute(file),
  file,
});

export function siblingWork(key: WorkKey, route: string): DocumentWorkKey {
  if (key.binding !== "document")
    throw Error(`${route} Work binds a document; ${workKey(key)} is a file's Work`);
  return bindWork(route, key.target);
}

const DOCUMENT_SEP = "/document:";
const FILE_PREFIX = "file:";

export function workKey(key: WorkKey): string {
  const valid = workKeySchema.parse(key);
  return valid.binding === "document"
    ? `${valid.route}${DOCUMENT_SEP}${valid.target}`
    : `${FILE_PREFIX}${valid.file.home}/${valid.file.path}`;
}

export function parseWorkKey(key: string): WorkKey | null {
  if (key.startsWith(FILE_PREFIX)) {
    const rest = key.slice(FILE_PREFIX.length);
    const cut = rest.indexOf("/");
    if (cut < 0) return null;
    const file = fileAddressSchema.safeParse({
      home: rest.slice(0, cut),
      path: rest.slice(cut + 1),
    });
    return file.success ? bindFile(file.data) : null;
  }
  const cut = key.indexOf("/");
  if (cut < 0 || !key.startsWith(DOCUMENT_SEP, cut)) return null;
  const parsed = workKeySchema.safeParse({
    binding: "document",
    route: key.slice(0, cut),
    target: key.slice(cut + DOCUMENT_SEP.length),
  });
  return parsed.success ? parsed.data : null;
}

export const workQuery = (key: WorkKey): { target: DocumentKey } | { file: string } =>
  key.binding === "document"
    ? { target: key.target }
    : { file: `${key.file.home}/${key.file.path}` };

const routeStatePatchSchema = z.strictObject({
  path: z.array(z.union([z.string(), z.number()]), {
    error: 'must be a segment array, e.g. ["scope","edit"]',
  }),
  value: z.unknown().optional(),
});
export type RouteStatePatch = z.infer<typeof routeStatePatchSchema>;

const historyMetaSchema: z.ZodType<JsonValue> = z.json();
const historyMetaRefusalCodes = ["invalid_meta", "meta_too_large"] as const;
export type HistoryMetaRefusalCode = (typeof historyMetaRefusalCodes)[number];

export const workWriteSchema = z.object({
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
  by: import("./route-doc.ts").WorkAuthor;
  actor: ShellTimelineActor;
  eventScope: { document: DocumentKey } | null;
  press: string | null;
  step?: string;
  label?: string;
  meta?: JsonValue;
  detail?: "unavailable";
  restoreOf?: number;
  receiptId?: string;
  base: number;
  revision: number;
  patches: RouteStatePatch[];
  inverse: RouteStatePatch[];
  undoable: boolean;
  at: number;
  replay?: true;
};

export const workEditRecordSchema = z.object({
  kind: z.enum(["apply", "restore", "publish", "retire"]),
  actor: z.lazy(() => shellTimelineActorSchema),
  at: z.number().int(),
  changes: z.array(
    z.object({
      path: z.array(z.union([z.string(), z.number()])),
      before: z.unknown().optional(),
      after: z.unknown().optional(),
    }),
  ),
  press: z.string().min(1).nullable().optional(),
  label: z.string().trim().min(1).optional(),
  meta: historyMetaSchema.optional(),
  receipt: z.string().min(1).optional(),
  restores: z.number().int().positive().optional(),
  undone: z.literal(true).optional(),
  consumedBy: z.string().min(1).optional(),
});
export type WorkEditRecord = z.infer<typeof workEditRecordSchema>;
export interface WorkEdit {
  readonly revision: number;
  readonly base: number;
  readonly record: WorkEditRecord;
}

export type RouteWriteKind = "error" | "refused" | "advisory" | "partial";

export type RouteStateWriteResult =
  | {
      ok: true;
      revision: number;
      handle: import("./command.ts").WorkHandle;
      doc?: unknown;
      result?: unknown;
      write: WorkWriteAck;
    }
  | {
      ok: false;
      kind: RouteWriteKind;
      error: string;
      hint: string;
      code?: import("./route-doc.ts").RouteRefusalCode;
      revision?: number;
    }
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
