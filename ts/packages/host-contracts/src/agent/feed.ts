import { z } from "zod";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";
import { HOME_SETTINGS_FILE, type FileAddress } from "./route-state.ts";

export const FEED_PATH = "/feed";

export const feedDepSchema = z
  .string()
  .regex(/^(?:(?:work|document|receipts|reading):.+|file:[^/\s]+\/.+|machine|inventory|shell)$/)
  .brand<"FeedDep">();
export type FeedDep = z.infer<typeof feedDepSchema>;
const homeIdSchema = z.string().regex(/^[^/\s]+$/);
const fileDep = (home: string, path: string) =>
  feedDepSchema.parse(`file:${homeIdSchema.parse(home)}/${z.string().min(1).parse(path)}`);
export const feedDep = {
  work: (address: string) => feedDepSchema.parse(`work:${address}`),
  document: (document: DocumentKey) => feedDepSchema.parse(`document:${document}`),
  file: fileDep,
  home: (home: string) => fileDep(home, "."),
  settings: (tier: "firm" | "user" | "project", owner: string) =>
    tier === "firm" ? fileDep("firm", "Settings") : fileDep(tier, `Settings/${owner}.json`),
  ofHome: (home: string): FeedDep =>
    home === "firm" ? feedDep.settings("firm", "*") : feedDep.home(home),
  ofFile: ({ home, path }: FileAddress): FeedDep => {
    if (home.startsWith("pod:")) return feedDep.home("pods");
    const owner = HOME_SETTINGS_FILE.exec(path)?.[1];
    if (!owner) throw Error(`No watcher publishes a change of ${home}/${path}`);
    return feedDep.settings(home === "user" || home === "firm" ? home : "project", owner);
  },
  reading: (name: string, subject: string) => feedDepSchema.parse(`reading:${name}/${subject}`),
  receipts: (document: DocumentKey) => feedDepSchema.parse(`receipts:${document}`),
  capture: (store: "family" | "families-reading" | "families-matrix" | "kept", id?: string) =>
    fileDep("captures", id === undefined ? store : `${store}/${id}`),
  machine: feedDepSchema.parse("machine"),
  inventory: feedDepSchema.parse("inventory"),
  shell: feedDepSchema.parse("shell"),
} as const;

export const feedEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("work"),
    key: z.string(),
    revision: z.number().int().nonnegative(),
    dep: feedDepSchema,
  }),
  z.strictObject({ kind: z.literal("reading"), key: z.string(), dep: feedDepSchema }),
  z.strictObject({
    kind: z.literal("command"),
    id: z.string(),
    key: z.string(),
    state: z.enum(["running", "succeeded", "failed", "unknown", "incomplete", "cancelled"]),
    dep: feedDepSchema,
  }),
  z.strictObject({
    kind: z.literal("document"),
    action: z.enum(["document-opened", "document-closed", "document-moved"]),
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

export const staleUnder = (
  held: { readonly seq: number; readonly deps: readonly string[] },
  fact: FeedFact,
): boolean => fact.seq > held.seq && held.deps.includes(fact.event.dep);
