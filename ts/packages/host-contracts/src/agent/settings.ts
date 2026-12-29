import { z } from "zod";
import { packageIdSchema, packageMemberPathSchema } from "./contribution.ts";
import { fileAddressSchema, type FileAddress, type RouteStateSpec } from "./route-state.ts";
import { draftCellSchema } from "./draft.ts";
import { writeIntentSchema } from "./write-intent.ts";
import type { Command } from "./command.ts";

const settingsProposalSourceSchema = z.object({
  blockId: z.string(),
  rowIdx: z.number().int().nonnegative().optional(),
  colIdx: z.number().int().nonnegative().optional(),
  note: z.string().nullish(),
});
const settingsFieldStateSchema = draftCellSchema(z.unknown(), {
  deletable: true,
  extend: {
    sources: z.array(settingsProposalSourceSchema).nullish(),
  },
});
type SettingsFieldState = z.infer<typeof settingsFieldStateSchema>;

export const podMemberSchema = z.strictObject({
  pod: packageIdSchema,
  path: packageMemberPathSchema,
});
export type PodMember = z.infer<typeof podMemberSchema>;
export const podMemberSourceSchema = podMemberSchema.extend({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type PodMemberSource = z.infer<typeof podMemberSourceSchema>;
export const podDraftSourceSchema = z.object({
  pod: packageIdSchema.optional(),
  path: packageMemberPathSchema,
  content: z.string(),
});
export type PodDraftSource = z.infer<typeof podDraftSourceSchema>;
export const podMemberFile = (member: PodMember): FileAddress => ({
  home: `pod:${member.pod}`,
  path: member.path,
});

const settingsBasisSchema = z.object({
  file: fileAddressSchema,
  rawContent: z.string(),
  sha256: z.string().min(1),
});
const fileWorkDocumentSchema = z.object({
  basis: settingsBasisSchema.nullable().default(null).meta({ title: "file read", internal: true }),
  fields: z.record(z.string(), settingsFieldStateSchema).default({}),
  writeIntent: writeIntentSchema.default({}),
});
export type FileWorkDocument = z.infer<typeof fileWorkDocumentSchema>;

export const podsRouteState = {
  route: "pods" as const,
  scopeKind: "file",
  title: "Pods",
  description: "Review, validate, and save proposed changes to one pod member.",
  schema: fileWorkDocumentSchema,
} satisfies RouteStateSpec<typeof fileWorkDocumentSchema>;

const settingsFileWorkDocumentSchema = fileWorkDocumentSchema.extend({
  basis: settingsBasisSchema
    .extend({ sha256: z.string().min(1).nullable() })
    .nullable()
    .default(null)
    .meta({ title: "file read", internal: true }),
});
export const settingsRouteState = {
  route: "settings" as const,
  scopeKind: "file",
  title: "Settings",
  description: "Review and save staged changes to one settings file at its saved home.",
  schema: settingsFileWorkDocumentSchema,
} satisfies RouteStateSpec<typeof settingsFileWorkDocumentSchema>;

export const settingsFileActions = {
  "settings.adopt": {
    catalogEffect: "SessionWrite",
    autoAdopt: true,
    title: "Take the saved settings file as the starting point",
    finds: ["reload settings", "settings changed on disk", "use the saved file"],
    says: "Adopt the settings file's saved bytes as the Work's basis; replacing pending edits requires explicit intent.",
    needs: "nothing",
    effect: "command",
    dirties: [],
    input: z.object({
      sha256: z.string().nullable().optional(),
      replaceEdits: z.boolean().default(false),
    }),
  },
  "settings.apply": {
    catalogEffect: "SessionWrite",
    title: "Write reviewed settings edits to their file",
    finds: ["save settings", "apply settings", "write settings"],
    says: "Apply the reviewed edits to the settings file they were staged on; refused when the file changed since its basis.",
    needs: "nothing",
    effect: "command",
    dirties: [],
    input: z.strictObject({}),
  },
} as const satisfies Record<string, Command>;

function settingsFieldSegments(pointer: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/"))
    throw new Error(
      `Settings field keys are JSON Pointers and must start with "/" — got "${pointer}".`,
    );
  return pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function settingsFieldDirectives(root: unknown, segments: string[]): string[] | null {
  let cursor = root;
  let inherited: string[] | null = null;
  for (const [index, segment] of segments.entries()) {
    if (cursor == null || typeof cursor !== "object") return inherited;
    const object = cursor as Record<string, unknown>;
    if (
      ("$preset" in object || "$include" in object) &&
      !(index === segments.length - 1 && segment.startsWith("$"))
    ) {
      const directive = object.$preset ?? object.$include;
      inherited = (Array.isArray(directive) ? directive : [directive]).filter(
        (value): value is string => typeof value === "string",
      );
      if ("$include" in object || !Object.hasOwn(object, segment)) return inherited;
    }
    if (!Object.hasOwn(object, segment)) return inherited;
    cursor = object[segment];
  }
  return null;
}

export function settingsFieldPointer(segments: string[]): string {
  return segments
    .map((segment) => `/${segment.replaceAll("~", "~0").replaceAll("/", "~1")}`)
    .join("");
}

const resolves = (root: unknown, segments: string[]) => {
  let cursor = root;
  for (const key of segments) {
    if (cursor === null || typeof cursor !== "object" || !Object.hasOwn(cursor, key)) return false;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor !== null && typeof cursor === "object";
};

export function settingsCandidate(
  rawContent: string,
  fields: Record<string, SettingsFieldState>,
): string {
  const edits = Object.entries(fields).filter(([, field]) => field.edit);
  const raw = edits.find(([pointer]) => pointer === "")?.[1];
  const rootEdit = raw?.edit ?? null;
  if (rootEdit && (rootEdit.delete || typeof rootEdit.value !== "string"))
    throw new Error("The root edit must contain exact raw text.");
  const base = rootEdit ? (rootEdit.value as string) : rawContent;
  const pointers = edits.filter(([pointer]) => pointer !== "");
  if (!pointers.length) return base;
  const parse = (text: string): unknown => JSON.parse(text.replace(/^\uFEFF/, ""));
  const root = parse(base);
  if (root === null || typeof root !== "object" || Array.isArray(root))
    throw new Error("The authored JSON must be an object before fields can be edited.");
  let basisRoot: unknown;
  try {
    basisRoot = rootEdit ? parse(rawContent) : root;
  } catch {
    basisRoot = undefined;
  }
  for (const [pointer, field] of pointers) {
    const segments = settingsFieldSegments(pointer);
    const parent = segments.slice(0, -1);
    if (rootEdit && resolves(basisRoot, parent) && !resolves(root, parent))
      throw new Error(`Staged field ${pointer} no longer resolves in the edited draft.`);
    if (
      !segments.length ||
      segments.some((key) => ["__proto__", "constructor", "prototype"].includes(key))
    )
      throw new Error("A field edit must address a safe non-root JSON pointer.");
    if (settingsFieldDirectives(root, segments))
      throw new Error("This value belongs to a shared fragment. Open that fragment to edit it.");
    const edit = field.edit!;
    let cursor = root as Record<string, unknown>;
    for (const key of segments.slice(0, -1)) {
      if (Array.isArray(cursor) && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= cursor.length))
        throw new Error("Array edits require an existing numeric index.");
      const next = cursor[key];
      if (next == null) cursor[key] = {};
      else if (typeof next !== "object")
        throw new Error(`Cannot edit through non-object field ${key}.`);
      cursor = cursor[key] as Record<string, unknown>;
    }
    const leaf = segments.at(-1)!;
    if (Array.isArray(cursor) && (!/^(0|[1-9][0-9]*)$/.test(leaf) || Number(leaf) >= cursor.length))
      throw new Error("Array edits require an existing numeric index.");
    if (edit.delete && Array.isArray(cursor)) cursor.splice(Number(leaf), 1);
    else if (edit.delete) delete cursor[leaf];
    else cursor[leaf] = edit.value;
  }
  return JSON.stringify(root, null, 2);
}
