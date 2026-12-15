import { z } from "zod";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";
import { HOME_SETTINGS_FILE, type FileAddress } from "./route-state.ts";

/**
 * The one change stream (ADR 0067, Contract 3): `GET /feed?after=<seq>` is Server-Sent Events over
 * `pe.db` `host_fact`, one stream per browser tab. Three frames:
 *
 * - `event: fact`, `id: <seq>`, data {@link feedFactSchema}: one published fact, in `seq` order.
 * - `event: gap`, data {@link feedCursorSchema}: the host no longer holds every fact after the
 *   reader's `after`. The reader re-reads each snapshot it holds; the stream continues after `seq`.
 * - `event: ping`, data {@link feedCursorSchema}: the stream has delivered everything up to `seq`.
 *   Sent on open and as a heartbeat.
 *
 * A reader keeps the last `seq` it saw and reconnects with `?after=<seq>`, so it neither misses nor
 * repeats a fact. Without `after` the stream starts at the newest fact.
 */
export const FEED_PATH = "/feed";

/**
 * A canonical dependency key (Seam 2): what one fact moves and what one read depends on. A read
 * answers `deps`; a fact names one `dep`; the reader re-reads when a later fact names a dep it holds.
 * Branded, so a key is built only by {@link feedDep} or decoded from the wire, never spelled by hand.
 *
 * `work:<workKey>` · `document:<DocumentKey>` · `file:<HomeId>/<path>` · `receipts:<DocumentKey>` ·
 * `machine` · `inventory` · `shell`.
 */
export const feedDepSchema = z
  .string()
  .regex(/^(?:(?:work|document|receipts):.+|file:[^/\s]+\/.+|machine|inventory|shell)$/)
  .brand<"FeedDep">();
export type FeedDep = z.infer<typeof feedDepSchema>;
/**
 * One home a file dep names: a settings tier (`firm`, `user`, `project`) or a declared home's key
 * (`home-file:Catalogs`). No slash, so the first `/` always ends the home.
 */
const homeIdSchema = z.string().regex(/^[^/\s]+$/);
const fileDep = (home: string, path: string) =>
  feedDepSchema.parse(`file:${homeIdSchema.parse(home)}/${z.string().min(1).parse(path)}`);
/** The one place a dependency key is spelled. */
export const feedDep = {
  /** One Work, by its address (`workKey()`). */
  work: (address: string) => feedDepSchema.parse(`work:${address}`),
  document: (document: DocumentKey) => feedDepSchema.parse(`document:${document}`),
  file: fileDep,
  /** A whole home as its reader takes it (every tier's files under its directory). */
  home: (home: string) => fileDep(home, "."),
  /**
   * One tier's `Settings/<owner>.json`. The firm tier is watched as one directory (its watcher
   * names no owner), so every firm owner shares one dep: coarser, never missed. The project tier
   * is not split by project: a project home's write moves every project's read of that owner.
   */
  settings: (tier: "firm" | "user" | "project", owner: string) =>
    tier === "firm" ? fileDep("firm", "Settings") : fileDep(tier, `Settings/${owner}.json`),
  /**
   * What one home's watcher publishes on any change under it. The firm watcher names no owner, so
   * the firm home moves its whole `Settings` directory (the dep every firm owner shares).
   */
  ofHome: (home: string): FeedDep =>
    home === "firm" ? feedDep.settings("firm", "*") : feedDep.home(home),
  /**
   * The fact a file Work's file moves with, as its watcher publishes it: a pod member with the Pods
   * home, a tier's `Settings/<owner>.json` with that tier's setting dep. Any other file has no
   * watcher, so it refuses rather than name a dep no fact ever moves.
   */
  ofFile: ({ home, path }: FileAddress): FeedDep => {
    if (home.startsWith("pod:")) return feedDep.home("pods");
    const owner = HOME_SETTINGS_FILE.exec(path)?.[1];
    if (!owner) throw Error(`No watcher publishes a change of ${home}/${path}`);
    return feedDep.settings(home === "user" || home === "firm" ? home : "project", owner);
  },
  receipts: (document: DocumentKey) => feedDepSchema.parse(`receipts:${document}`),
  /**
   * One entry of the host's own capture store (`cache.db`): what a saved families capture, families
   * matrix or family capture moves, or (no `id`) a whole store such as every kept capture. Its own
   * home, so a saved capture never reads as a model change.
   */
  capture: (store: "family" | "families-reading" | "families-matrix" | "kept", id?: string) =>
    fileDep("captures", id === undefined ? store : `${store}/${id}`),
  machine: feedDepSchema.parse("machine"),
  inventory: feedDepSchema.parse("inventory"),
  shell: feedDepSchema.parse("shell"),
} as const;

export const inventoryActions = [
  "inventory-arrived",
  "inventory-departed",
  "inventory-moved",
] as const;
export const nativeDocumentActions = [
  "document-opened",
  "document-closed",
  "document-saved",
  "document-sync",
] as const;
export const documentActions = [...inventoryActions, ...nativeDocumentActions] as const;

/** Every variant carries the `dep` it moves; the host stamps it on each fact it publishes (Seam 2). */
export const feedEventSchema = z.discriminatedUnion("kind", [
  /** A Work reached `revision`. `key` is its address (`workKey`). */
  z.strictObject({
    kind: z.literal("work"),
    key: z.string(),
    revision: z.number().int().nonnegative(),
    dep: feedDepSchema,
  }),
  /** A value read under `key` is out of date; `dep` is the canonical dep the change moves. */
  z.strictObject({ kind: z.literal("reading"), key: z.string(), dep: feedDepSchema }),
  /** A command's receipt moved. `held` is the notice of a guarded act (ADR 0038, ADR 0052). */
  z.strictObject({
    kind: z.literal("command"),
    id: z.string(),
    key: z.string(),
    state: z.enum(["running", "succeeded", "failed", "unknown", "incomplete", "cancelled"]),
    held: z.string().nullable(),
    /** `receipts:<DocumentKey>` for a document-targeted command; `shell` for a host or session one. */
    dep: feedDepSchema,
  }),
  z.strictObject({
    kind: z.literal("document"),
    action: z.enum(documentActions),
    document: documentKeySchema,
    next: documentKeySchema.nullable(),
    dep: feedDepSchema,
  }),
]);

export const feedFactSchema = z.strictObject({
  seq: z.number().int().positive(),
  event: feedEventSchema,
});
export type FeedFact = z.infer<typeof feedFactSchema>;

export const feedCursorSchema = z.strictObject({ seq: z.number().int().nonnegative() });

/** A held stateless read is stale under a fact after its `seq` that names a dep it holds. */
export const staleUnder = (
  held: { readonly seq: number; readonly deps: readonly string[] },
  fact: FeedFact,
): boolean => fact.seq > held.seq && held.deps.includes(fact.event.dep);
