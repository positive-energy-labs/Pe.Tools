import { authorSchema, type Author } from "./author.ts";
import type { GraphJsonValue as JsonValue } from "./route-graph.ts";
/** Shared Work schemas and semantic commands. The host stamps authorship and checks revisions.
 * Authored edits and optional suggestions use one model for human and Pea. External effects
 * belong to ActionJournal; observations and readback use trusted host publication contracts.
 */
import { z } from "zod";
import { shellTimelineActorSchema, type ShellTimelineActor } from "./caller.ts";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";
import { packageIdSchema, packageMemberPathSchema } from "./contribution.ts";

export interface RouteStateSpec<TSchema extends z.ZodType> {
  /** Route name, e.g. `parameter-links` — the URL segment transport adapters key on. */
  route: string;
  /** Retired Work addresses: preserve their bytes at startup, never read or migrate their cells. */
  retired?: readonly string[];
  /** Home-file owners shown in this route's Timeline, independent of its Work address. */
  settingsOwners?: readonly string[];
  /** Human-facing discovery metadata; adapters should not duplicate this. */
  title: string;
  description: string;
  /** Search words for this route's edit door. */
  finds?: readonly string[];
  /**
   * What this route's Work binds to: an open Revit document, or one home file (a Pod member).
   * Absent reads as `document` until every spec names it (Wave 2 makes it required).
   */
  scopeKind?: WorkScopeKind;
  schema: TSchema;
  /**
   * Current decoded Work schema stamp, independent of the transport envelope version. There is no
   * migration. A different stamp resets the saved Work.
   */
  schemaVersion?: number;
  editable?: readonly import("./command.ts").WorkPath[];
  /** Refuse newly authored values before the saved Work schema can normalize them. */
  validateEdit?: (next: unknown, prior: unknown, by: Author) => string | null;
  /** Domain-derived bookkeeping after an authored edit, before validation. */
  reconcileEdit?: (next: unknown, patches: readonly RouteStatePatch[]) => unknown;
  /**
   * Host-authored Work: the one command that writes it, where the host stamps each entry's author
   * from the caller (findings, ADR 0035 rule 9). Such a Work has no generic door: apply and start
   * refuse and name this command, and undo steps only the caller's own writes.
   */
  authoredThrough?: string;
}

/** Why the generic apply and start doors refuse this Work, or null when it takes generic writes. */
export const hostAuthoredRefusal = (
  spec: Pick<RouteStateSpec<z.ZodType>, "title" | "authoredThrough"> | undefined,
) =>
  spec?.authoredThrough
    ? `${spec.title} are written through the ${spec.authoredThrough} command, which stamps the author from the caller`
    : null;

/**
 * A registration's check on a write the schema already admitted, run before it lands, for
 * truth only the host can read (Families: the family types a cell key names). Null admits.
 */
export type RouteWriteAdmission = (
  doc: unknown,
  patches: readonly RouteStatePatch[],
  ctx: { scope: WorkKey; by: import("./route-doc.ts").WorkAuthor; prior: unknown },
) => Promise<import("./families.ts").FamiliesRefusal | null>;

/** Work has one binding. A Revit document is named by its SDK key. */
const workFields = {
  route: z.string().min(1).max(100),
  target: z.null(),
  work: z.never().optional(),
};
export const workKeySchema = z.discriminatedUnion("binding", [
  z.strictObject({ ...workFields, binding: z.literal("document"), target: documentKeySchema }),
  z.strictObject({
    ...workFields,
    binding: z.literal("workspace"),
    work: z.string().trim().min(1).max(200),
  }),
  z.strictObject({ ...workFields, binding: z.literal("host") }),
]);
export type WorkKey = z.infer<typeof workKeySchema>;

/** Each binding owns admission against the current document key or named workspace. */
export function workBinding(key: WorkKey) {
  return {
    admits(document: DocumentKey | null, workspace = false): boolean {
      switch (key.binding) {
        case "document":
          return key.target === document;
        case "workspace":
          return workspace;
        case "host":
          return false;
      }
    },
  };
}

export function bindWork(route: string, target: DocumentKey | null, work?: string): WorkKey {
  if (work !== undefined) return { binding: "workspace", route, target: null, work };
  if (target !== null) return { binding: "document", route, target };
  return { binding: "host", route, target: null };
}

export const canonicalWorkKey = (key: WorkKey): WorkKey =>
  bindWork(key.route, key.target, key.work);

/**
 * The storage key of one Work. `parseWorkKey` is its inverse for a `WorkRef`; a document key keeps
 * the spelling legacy document Work already stores under. The `WorkKey` arm retires in Wave 2.
 */
export function workKey(key: WorkKey | WorkRef): string {
  if (!("binding" in key)) {
    const ref = workRefSchema.parse(key);
    return "route" in ref
      ? `${ref.route}${DOCUMENT_SEP}${ref.scope.document}`
      : `${FILE_PREFIX}${ref.scope.file.home}/${ref.scope.file.path}`;
  }
  switch (key.binding) {
    case "workspace":
      return `${key.route}/workspace:${key.work}`;
    case "document":
      return `${key.route}/document:${key.target}`;
    case "host":
      return `${key.route}/target:`;
  }
}

/** The inverse of `workKey` over `WorkRef`; null for anything it did not mint (legacy host/workspace keys too). */
export function parseWorkKey(key: string): WorkRef | null {
  if (key.startsWith(FILE_PREFIX)) {
    const rest = key.slice(FILE_PREFIX.length);
    const cut = rest.indexOf("/");
    if (cut < 0) return null;
    const file = fileAddressSchema.safeParse({
      home: rest.slice(0, cut),
      path: rest.slice(cut + 1),
    });
    return file.success ? { scope: { kind: "file", file: file.data } } : null;
  }
  const cut = key.indexOf("/");
  if (cut < 0 || !key.startsWith(DOCUMENT_SEP, cut)) return null;
  const ref = workRefSchema.safeParse({
    route: key.slice(0, cut),
    scope: { kind: "document", document: key.slice(cut + DOCUMENT_SEP.length) },
  });
  return ref.success ? ref.data : null;
}

/* ── Real-scope Work: a document or one home file ────────────────────────── */

/** A Work route's name as it appears in a key: no `/` or `:`, so a key splits at its first `/`. */
export const workRouteSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[^/:\s]+$/, "A Work route has no '/', ':' or whitespace");
/**
 * A project id names a project home; it never carries a path separator. Lowercase only, never ending
 * in `.`: a project home is a folder, and NTFS folds case and strips a trailing dot, so `Tower`,
 * `tower.` and `tower` would otherwise mint three Works for one folder.
 */
const projectIdSchema = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9_-])?$/,
    "A project id is lowercase, not ending in '.'",
  );
export type FileHome = "user" | "firm" | `project:${string}` | `pod:${string}`;
/** The home a file lives under. A project home resolves at bind; an unresolved one refuses there. */
export const fileHomeSchema: z.ZodType<FileHome, string> = z
  .string()
  .refine(
    (home): home is FileHome =>
      home === "user" ||
      home === "firm" ||
      (home.startsWith("project:") && projectIdSchema.safeParse(home.slice(8)).success) ||
      (home.startsWith("pod:") && packageIdSchema.safeParse(home.slice(4)).success),
    "Expected user, firm, project:<id> or pod:<package id>",
  );
/**
 * One file, relative to its home: no leading slash, traversal, backslash or encoded separator.
 * `path` keeps its exact casing, so on a case-insensitive filesystem (NTFS) `Fans.json` and
 * `fans.json` still name two Works for one file. Wave 2 closes that at bind: binding refuses a
 * FileAddress whose path casing differs from the casing on disk.
 */
export const fileAddressSchema = z.strictObject({
  home: fileHomeSchema,
  path: packageMemberPathSchema,
});
export type FileAddress = z.output<typeof fileAddressSchema>;

/** What one Work is about: an open document, or one home file. There is no host or workspace scope. */
export const workScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("document"), document: documentKeySchema }),
  z.strictObject({ kind: z.literal("file"), file: fileAddressSchema }),
]);
export type WorkScope = z.output<typeof workScopeSchema>;
export type WorkScopeKind = WorkScope["kind"];

/**
 * One Work's identity. Document Work is route-scoped; file Work is not (one file = one Work, whatever
 * route opened it), so its arm has no route to disagree about.
 */
export type WorkRef =
  | { readonly route: string; readonly scope: Extract<WorkScope, { kind: "document" }> }
  | { readonly scope: Extract<WorkScope, { kind: "file" }> };
export const workRefSchema: z.ZodType<WorkRef> = z.union([
  z.strictObject({ route: workRouteSchema, scope: workScopeSchema.options[0] }),
  z.strictObject({ scope: workScopeSchema.options[1] }),
]);

const DOCUMENT_SEP = "/document:";
const FILE_PREFIX = "file:";

/** A spec's scope kind; absent is `document` (see `RouteStateSpec.scopeKind`). */
export const routeScopeKind = (spec: Pick<RouteStateSpec<z.ZodType>, "scopeKind">): WorkScopeKind =>
  spec.scopeKind ?? "document";
/** What a caller must supply before this route's Work opens: an open document, or nothing. */
export const routeNeeds = (
  spec: Pick<RouteStateSpec<z.ZodType>, "scopeKind">,
): "document" | "nothing" => (routeScopeKind(spec) === "file" ? "nothing" : "document");

/** The document type a spec's schema parses to. */
export type RouteDocOf<TSpec> =
  TSpec extends RouteStateSpec<infer TSchema> ? z.infer<TSchema> : never;

/** A segment-array patch. Omit `value` to delete. Host-issued restore may replace the root at []. */
export const routeStatePatchSchema = z.strictObject({
  path: z.array(z.union([z.string(), z.number()]), {
    error: 'must be a segment array, e.g. ["scope","edit"]',
  }),
  value: z.unknown().optional(),
});
export type RouteStatePatch = z.infer<typeof routeStatePatchSchema>;

const historyMetaSchema: z.ZodType<JsonValue> = z.json();
/** The host write door's history-detail refusals; every reader names them from here. */
export const historyMetaRefusalCodes = ["invalid_meta", "meta_too_large"] as const;
export type HistoryMetaRefusalCode = (typeof historyMetaRefusalCodes)[number];
export const isHistoryMetaRefusalCode = (code: unknown): code is HistoryMetaRefusalCode =>
  (historyMetaRefusalCodes as readonly unknown[]).includes(code);
/** Serialized history detail ceiling at the host write door. */
export const HISTORY_META_MAX_BYTES = 4096;

/** One invocation, never one identity per patch. Authorship comes from the host principal. */
export const workWriteSchema = z.object({
  causalParent: z.string().min(1).optional(),
  label: z.string().trim().min(1).optional(),
  /** Route presentation; never inverse, authorship, or authority. */
  meta: historyMetaSchema.optional(),
  patches: z.array(routeStatePatchSchema),
  expectedRevision: z.number().int().nonnegative(),
  press: z.string().min(1).nullable(),
  kind: z.enum(["apply", "restore"]).default("apply"),
  restoreOf: z.number().int().positive().optional(),
});
export type WorkWrite = z.infer<typeof workWriteSchema>;
export type WorkWriteAck = {
  key: WorkKey;
  kind: "apply" | "restore" | "publish";
  by: import("./route-doc.ts").WorkAuthor;
  actor: ShellTimelineActor;
  /** Document at commit, independent of the Work address after relocation. */
  eventScope: { document: DocumentKey } | null;
  press: string | null;
  /** Host-issued step identity and exact transition restored, never inferred from patch equality. */
  step?: string;
  label?: string;
  /** Route presentation; never inverse, authorship, or authority. */
  meta?: JsonValue;
  /** Host verdict at load: stored `meta` no longer decodes under the admitted schema. */
  detail?: "unavailable";
  restoreOf?: number;
  /** Receipt whose confirmed outcome retired these cells. */
  receiptId?: string;
  base: number;
  revision: number;
  /** The accepted delta, including stamps, parent creation and reconciliation. */
  patches: RouteStatePatch[];
  inverse: RouteStatePatch[];
  undoable: boolean;
  /** When the host accepted it (ms); a reloaded tab's History reads this, not its own clock. */
  at: number;
  /** Sent from the host's retained window when a reader subscribed: history it inherits, not a live edit. */
  replay?: true;
  /** Recovery keeps the unparsed envelope at this host-owned location. */
};

/** The wire form of an accepted write: what the host stamped, validated where a browser receives it. */
export const workWriteAckSchema: z.ZodType<WorkWriteAck> = z.object({
  key: workKeySchema,
  kind: z.enum(["apply", "restore", "publish"]),
  by: authorSchema,
  actor: z.lazy(() => shellTimelineActorSchema),
  eventScope: z.strictObject({ document: documentKeySchema }).nullable(),
  press: z.string().min(1).nullable(),
  step: z.string().min(1).optional(),
  label: z.string().trim().min(1).optional(),
  /** Route presentation; never inverse, authorship, or authority. */
  meta: historyMetaSchema.optional(),
  detail: z.literal("unavailable").optional(),
  receiptId: z.string().min(1).optional(),
  restoreOf: z.number().int().positive().optional(),
  base: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  patches: z.array(routeStatePatchSchema),
  inverse: z.array(routeStatePatchSchema),
  undoable: z.boolean(),
  at: z.number(),
  replay: z.literal(true).optional(),
});

export type RouteWriteKind = "error" | "refused" | "advisory" | "partial";

export type RouteStateWriteResult =
  | {
      ok: true;
      revision: number;
      /** The written Work's one handle (ADR 0030 rule 9). */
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

/** A refused write's prose: the route's error, or the Families door's `agentHint`. */
export const refusalText = (refused: Extract<RouteStateWriteResult, { ok: false }>): string =>
  "agentHint" in refused ? refused.agentHint : refused.error;

/* ── Bindings (substrate-owned doc segment) ────────────────────────────────── */

/** A route document's named external bindings (a profile, a settings file). The Revit session is
 * never a binding: it is part of the Target the document is keyed under. */
export const bindSchema = z.object({ id: z.string(), label: z.string() });
export type Bind = z.infer<typeof bindSchema>;
export const routeBindingsSchema = z.object({}).catchall(bindSchema).default({});

/** Parse a raw route document; null when absent or invalid. */
export function parseRouteDoc<TSchema extends z.ZodType>(
  raw: unknown,
  spec: RouteStateSpec<TSchema>,
): z.infer<TSchema> | null {
  if (raw == null) return null;
  const result = spec.schema.safeParse(raw);
  return result.success ? result.data : null;
}

export function message(error: unknown): string {
  // A ZodError's own message is its issue list as pretty JSON, which a catalog `sources` line then repeats on every call.
  if (error instanceof z.ZodError)
    return error.issues
      .map((issue) => {
        const at = issue.path.length ? issue.path.join(".") : "(root)";
        // A schema's own refusal (a Work command naming its writeIntent cell) outranks the generic line.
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
