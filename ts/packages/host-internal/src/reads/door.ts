/**
 * The Pod-facing read door (`@pe/host-internal/read-graph`): what a Pod's host read imports by value.
 * Effect-free, the way `@pe/host-contracts/agent/subject-ref` is: a Pod artifact bundles only what it
 * imports, and the builder refuses an unpinned shared runtime (effect). Imports only zod and
 * effect-free subpaths; `tests/read-graph-door.test.ts` pins them. The evaluator imports from
 * here, never the reverse (the one edge back is the `ReadContext` type, erased).
 */
import { z } from "zod";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { settingTiersSchema } from "@pe/host-contracts/agent/tiered-setting";
import { feedDep, type FeedDep } from "@pe/host-contracts/agent/feed";
import {
  nativeArgs,
  nativeOutputAssets,
  nativeReadInput,
  nativeReadValue,
  type NativeArgs,
  type NativeValue,
} from "@pe/host-contracts/agent/native-output-read";
import { nativeDispatchDeclaration } from "../native-declaration.ts";
import type { AnyReadHandle, ReadHandle } from "@pe/host-contracts/agent/handle";
import type { ReadingLoad } from "@pe/host-contracts/agent/value";
import type { DocumentKey } from "@pe/host-contracts/agent/target";
import type { SettingTierRead } from "@pe/host-contracts/agent/tiered-setting";
import type { HostOperationKey } from "@pe/host-contracts/operation-types";
export type { CatalogReadKey } from "@pe/host-contracts/agent/handle";

export interface ReadContext {
  /** By handle: the registry resolves the body by key. By body or leaf until the route reads are converted. */
  read<I, D>(h: ReadHandle<string, I, D>, args: I): Promise<D>;
  read<I, O>(read: Read<I, O> | Leaf<I, O>, args: I): Promise<O>;
  /** Work by key, or a target document's Work for `owner` given its document ref (a Pod's door: no module import). */
  work(owner: string, scope: unknown): Promise<unknown>;
  /**
   * The one native door: any public catalog Read, typed and decoded by the host's generated catalog.
   * A read names no derived command, so an `Internal == true` Read is not reachable here (D-015).
   */
  native<K extends import("@pe/host-contracts/agent/handle").PublicReadKey>(
    key: K,
    args: NativeArgs<K>,
  ): Promise<NativeValue<K>>;
  /** The read side of the store: each is a recorded, invalidated input, never a plain file read. */
  readonly files: {
    /** The firm file layer (ADR 0026): the firm's per-owner `<owner>.json` decoded by `schema`, else `seed` with why. */
    firm<T>(owner: string, schema: z.ZodType<T>, seed: T): Promise<FirmValue<T>>;
    /** Every home tier's per-owner settings file for the target model (ADR 0037 rule 8), most specific first. */
    tiers(owner: string, target: DocumentKey | null): Promise<SettingTierRead[]>;
  };
  collect<K, I, O>(
    keys: readonly K[],
    options: {
      read: Read<I, O> | Leaf<I, O>;
      args: (keys: readonly K[]) => I;
      batch: number;
      key?: (key: K) => string;
      covered: (value: O) => readonly K[];
    },
  ): Promise<readonly O[]>;
  compute<I, O>(schema: z.ZodType<O>, inputs: I, pure: (inputs: I) => O): O;
}

export interface Read<I, O> {
  readonly name: string;
  readonly input: z.ZodType<I>;
  readonly output: z.ZodType<O>;
  readonly run: (ctx: ReadContext, args: I) => Promise<O> | O;
  readonly load?: ReadingLoad;
  /** The handle a `body()` serves; host registration joins its `uses` to bodies. */
  readonly contract?: AnyReadHandle;
}
export const read = <I, O>(name: string, definition: Omit<Read<I, O>, "name">): Read<I, O> =>
  Object.freeze({ name, ...definition });
/** A read with its input and output erased: what a table of bodies holds. */
type ErasedRead = Read<any, any>;
const bodies = new Map<string, ErasedRead>();
/**
 * The host half of a read handle: its body, registered under the handle's key so `ctx.read(handle)`
 * finds it. `read(name, def)` above stays until the route reads are converted (k2/read-sweep).
 */
export function body<K extends string, I, D>(
  h: ReadHandle<K, I, D>,
  run: (ctx: ReadContext, args: I) => Promise<D> | D,
): Read<I, D> {
  if (bodies.has(h.key)) throw Error(`Read '${h.key}' already has a body`);
  const made = read(h.key, {
    input: h.input,
    output: h.data,
    run,
    contract: h,
    ...(h.load && { load: h.load }),
  });
  bodies.set(h.key, made);
  return made;
}
/** The body a handle names: a route's `body()`, or the native door for a catalog Read. A handle with none is a contract nobody serves, and the read says so. */
export function bodyOf<I, D>(h: Pick<ReadHandle<string, I, D>, "key">): Read<I, D> {
  const native: ErasedRead | undefined = isOperation(h.key) ? nativeRead(h.key) : undefined;
  const made = bodies.get(h.key) ?? native;
  if (!made) throw Error(`Read '${h.key}' has no body on this host`);
  return made;
}
const isOperation = (key: string): key is HostOperationKey =>
  nativeDispatchDeclaration(key) !== undefined;
/**
 * What a leaf depends on (Seam 2): the canonical deps its args name, or `"immutable"` when no fact
 * can ever change its answer (a content-addressed file). Every leaf declares one; `leaf()` refuses
 * one that declares neither, and `repo-guards/leaf-deps` refuses a leaf built without `leaf()`.
 */
export type LeafDep<I> = DepOf<I> | "immutable";
// Method-declared, so a leaf stays assignable where a read infers its input from the call's args
// (like `content` below); `leaf()` still checks the dep against its own input.
type DepOf<I> = { dep(args: I): FeedDep | readonly FeedDep[] }["dep"];
export const DOOR_LEAF_NAMES = {
  documentMark: "document-mark",
  captureFile: "file:capture",
  native: "native",
  firmFile: "file:firm",
  settingsFile: "file:settings",
} as const;
export type DoorLeafName = (typeof DOOR_LEAF_NAMES)[keyof typeof DOOR_LEAF_NAMES];

export const LEAF_PREFIXES = {
  local: "local:",
  file: "file:",
  home: "home:",
} as const;

export interface Leaf<I, O, N extends string = string> {
  readonly name: N;
  readonly input: z.ZodType<I>;
  readonly output: z.ZodType<O>;
  readonly leaf: true;
  readonly dep: LeafDep<I>;
  /** Re-read this input before publication. Native bodies use their document mark instead. */
  readonly validate: boolean;
  /** Content identity may exclude sampling telemetry; the full evidence still reaches the pane. */
  content?(value: O, args: I): unknown;
}
/**
 * The dep each leaf name declared: a take by bare name (a host module's own sub-input) reads it. One
 * name has one dep: re-declaring a name with another dep is refused, never shadowed.
 */
const declared = new Map<string, LeafDep<any>>();
export const leaf = <I, O, const N extends string = string>(
  name: N,
  input: z.ZodType<I>,
  output: z.ZodType<O>,
  dep: LeafDep<I>,
  validate = true,
): Leaf<I, O, N> => {
  if (dep !== "immutable" && typeof dep !== "function")
    throw Error(`Leaf '${name}' declares neither dep(args) nor "immutable"`);
  const prior = declared.get(name);
  if (prior !== undefined && prior !== dep)
    throw Error(`Leaf '${name}' is already declared with another dep`);
  declared.set(name, dep);
  return Object.freeze({ name, input, output, leaf: true, dep, validate });
};
/** The dep a leaf name declared; a name no leaf declared is refused, never read as dependency-free. */
export function declaredDep(name: string): LeafDep<unknown> {
  const dep = declared.get(name);
  if (!dep) throw Error(`No leaf named '${name}' declares its dep`);
  return dep;
}
/** One leaf's deps for these args: sorted and unique; only an immutable leaf has none. */
export const leafDeps = <I>(dep: LeafDep<I>, args: I, name = "leaf"): readonly FeedDep[] => {
  if (dep === "immutable") return [];
  const deps = [...new Set([dep(args)].flat())].sort();
  if (!deps.length) throw Error(`Leaf '${name}' named no dep for these args; declare "immutable"`);
  return deps;
};
/** Validated last: a document mark fences every other input the read re-checked. */
export const documentMark = leaf(
  DOOR_LEAF_NAMES.documentMark,
  documentKeySchema,
  z.object({
    observedSince: z.number(),
    changedAt: z.number().nullable(),
    generation: z.number().int().nonnegative(),
  }),
  feedDep.document,
);
const assetFile = leaf(
  DOOR_LEAF_NAMES.captureFile,
  z.string().regex(/^[0-9a-f]{64}$/),
  z.string().regex(/^[0-9a-f]{64}$/),
  // Content-addressed: the sha names the bytes.
  "immutable",
  false,
);
export { nativeArgs, type NativeArgs, type NativeValue };
/**
 * A native answer moves with its document (the mark every document change moves) or, for a
 * host/session target, with the Machine census that names the sessions.
 */
const nativeLeaf = leaf(
  DOOR_LEAF_NAMES.native,
  nativeArgs,
  z.object({ body: z.unknown(), version: z.string().nullable() }),
  ({ target }) => (target.kind === "document" ? feedDep.document(target.key) : feedDep.machine),
  false,
);
const natives = new Map<string, unknown>();
/** Refuses every key that is not a catalog Read, at the door and again at the port's native take. */
export function nativeRead<K extends HostOperationKey>(
  key: K,
): Read<NativeArgs<K>, NativeValue<K>> {
  if (natives.has(key)) return natives.get(key) as Read<NativeArgs<K>, NativeValue<K>>;
  const operation = nativeDispatchDeclaration(key);
  if (!operation || !(operation.effect === "Read" || operation.effect === "TransactRead"))
    throw Error(`Input is not a catalog Read/Read: ${key}`);
  const input = nativeReadInput(key);
  const output = nativeReadValue(key);
  const handle = read(`input.native.${key}`, {
    input,
    output,
    async run(ctx, args) {
      const target = args.target;
      if (target.kind === "document") await ctx.read(documentMark, target.key);
      const value = output.parse(await ctx.read(nativeLeaf, { ...args, key }));
      for (const sha of nativeOutputAssets(key, value.body)) await ctx.read(assetFile, sha);
      return value;
    },
  });
  natives.set(key, handle);
  return handle as Read<NativeArgs<K>, NativeValue<K>>;
}
/** A firm owner names one file under the firm root; no separators, so no path escapes it. */
export const firmOwner = z.string().regex(/^[a-z0-9][a-z0-9.-]*$/i);
/** No firm home (ADR 0037): the firm file has no home, so its read refuses. The code keeps its first name. */
const noSharedRoot = z.strictObject({ refused: z.literal("no-shared-root") });
/** The file as read: absent (no json), unreadable or malformed (error), its parsed JSON, or refused. */
export const firmFileSchema = z.union([
  z.strictObject({
    path: z.string(),
    json: z.unknown().optional(),
    error: z.string().optional(),
  }),
  noSharedRoot,
]);
export type FirmFile = z.output<typeof firmFileSchema>;
/** The decoded layer, or the refusal: a reader that runs anyway runs on its named seed and says so. */
export type FirmValue<T> =
  | {
      firm: T;
      path: string;
      /** False when the seed stands in; `error` says why when the file exists and was not used. */
      present: boolean;
      error?: string;
    }
  | z.output<typeof noSharedRoot>;
/** The firm file layer (ADR 0026): the firm's per-owner `<owner>.json` as read, before `resolveFirm` decodes it. */
export const firm = leaf(DOOR_LEAF_NAMES.firmFile, firmOwner, firmFileSchema, (owner) =>
  feedDep.settings("firm", owner),
);
/**
 * Every home tier's per-owner settings file for a target model, as read (ADR 0037 rule 8; homes MAP
 * slice 6b). The project tier is the home the model's pointer names; `target: null` has none.
 */
export const settingsFile = leaf(
  DOOR_LEAF_NAMES.settingsFile,
  z.strictObject({ owner: firmOwner, target: documentKeySchema.nullable() }),
  settingTiersSchema,
  ({ owner, target }) => [
    feedDep.settings("user", owner),
    ...(target ? [feedDep.settings("project", owner)] : []),
    feedDep.settings("firm", owner),
  ],
);
/** Each value carries its source: the firm file when it decodes, else the engine default (seed). */
export function resolveFirm<T>(file: FirmFile, schema: z.ZodType<T>, seed: T): FirmValue<T> {
  if ("refused" in file) return file;
  const fallback = (error?: string) => ({
    firm: seed,
    path: file.path,
    present: false,
    ...(error === undefined ? {} : { error }),
  });
  if (file.error !== undefined) return fallback(file.error);
  if (!("json" in file)) return fallback();
  const parsed = schema.safeParse(file.json);
  return parsed.success
    ? { firm: parsed.data, path: file.path, present: true }
    : fallback(parsed.error.message);
}
