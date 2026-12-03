import { z } from "zod";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";
import { registerRowSchema } from "./notice-feed.ts";
import { navigationSnapshotSchema } from "./navigation.ts";
import { jsonValue, placeOpenTicketSchema, placeSchema, THREAD_TABS_MAX } from "./places.ts";

export const shellDomains = ["Machine", "Inventory", "Places", "Threads", "Work", "Runs"] as const;
export type ShellDomain = (typeof shellDomains)[number];
const domain = z.enum(shellDomains);
const counter = z.int().nonnegative();
export const shellBasisSchema = z.strictObject({
  incarnation: counter,
  epoch: counter,
  rev: counter,
});
export type ShellBasis = z.infer<typeof shellBasisSchema>;
export const shellVectorSchema = z.record(domain, shellBasisSchema);
export type ShellVector = z.infer<typeof shellVectorSchema>;
const reads = z.partialRecord(domain, shellBasisSchema);

/** The most of a reply's words the Runs reading carries; the chat holds the rest. */
export const REPLY_PREVIEW = 280;

/**
 * A reply's opening words: at most `REPLY_PREVIEW` characters with the ellipsis, cut at the last
 * space. With no space inside the limit (one long token), the cut lands mid-token.
 */
export function replyPreview(text: string) {
  const words = text.trim();
  if (words.length <= REPLY_PREVIEW) return words;
  const cut = words.slice(0, REPLY_PREVIEW - 1);
  const space = cut.search(/\s\S*$/);
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * A chat whose latest reply nobody has opened yet. The host keeps one number per chat, the highest
 * run the person has read; a chat is unread while its latest completed reply's run is above it.
 * Every surface reads this same list; a pop-up is only a courtesy over it.
 */
export const unreadReplySchema = z.strictObject({
  threadId: z.string().min(1),
  run: z.string().min(1),
  /** The engine's number for this run in its chat; reading the reply reads through it. */
  ordinal: counter,
  /** When the reply completed (epoch ms). */
  at: counter,
  /** The chat's title and the opening of the reply (`replyPreview`), as the host last read them. */
  what: z.string().max(300),
  says: z.string().max(REPLY_PREVIEW).nullable(),
  url: z.string().nullable(),
});
export type UnreadReply = z.infer<typeof unreadReplySchema>;

/** The most unread chats one Runs reading carries, the most recent; the rest wait their turn. */
export const UNREAD_CHATS_SHOWN = 200;

export const shellRunsSchema = z.strictObject({
  rows: z.array(registerRowSchema),
  /** The revision a person last read of each row that is not a chat's reply. */
  seen: z.record(z.string(), counter),
  /** One entry per unread chat, the `UNREAD_CHATS_SHOWN` most recent, oldest first. */
  replies: z.array(unreadReplySchema).max(UNREAD_CHATS_SHOWN),
  /** Every unread chat, shown or not; null until the host has read the chat roster. */
  unreadChats: counter.nullable(),
  delivery: z.strictObject({ tray: z.boolean(), looking: z.array(z.string()) }),
});
export type ShellRuns = z.infer<typeof shellRunsSchema>;
export const shellWorkSchema = navigationSnapshotSchema.omit({ threads: true });

const placeReads = z.strictObject({});
const placeId = placeSchema.shape.id;
const at = placeSchema.shape.at;
export const placeOpenIdentitySchema = placeOpenTicketSchema.extend({
  requestId: placeId,
});
export type PlaceOpenIdentity = z.infer<typeof placeOpenIdentitySchema>;
export const openPlaceActSchema = placeOpenIdentitySchema.extend({
  kind: z.literal("open-place"),
  reads: placeReads,
  destination: z.union([
    z.strictObject({ copyOf: placeId }),
    z.strictObject({
      route: placeSchema.shape.route,
      document: placeSchema.shape.document,
      work: placeSchema.shape.work,
      fields: placeSchema.shape.fields.optional(),
      show: z
        .strictObject({
          thread: z.string().min(1),
          facing: z.enum(["tutorial", "settings"]).optional(),
        })
        .optional(),
    }),
  ]),
});
export type OpenPlaceAct = z.infer<typeof openPlaceActSchema>;
/**
 * Place acts carry no row: each is the person's (or Pea's), made when they made it, and the host
 * applies it to the row as it stands (`PlaceStore.tla`). The row is the one store of a Place's
 * fields; a window's address only names the Place.
 */
const placeActSchemas = [
  /**
   * An opener: a link with fields and no live Place (a paste, a bookmark, a Page's link, Pea's
   * open). The route's Place policy determines the binding and whether copies are allowed.
   * The host updates named fields on the newest Place in that binding or enrolls one as `requestId`.
   * Replays return the recorded outcome within the named host start. A named document must be open.
   */
  openPlaceActSchema,
  /**
   * Place `id` is now on `document`. The fields its old document owned reset to their defaults;
   * nothing is remembered per document.
   */
  z.strictObject({
    kind: z.literal("retarget-place"),
    reads: placeReads,
    id: placeId,
    document: documentKeySchema,
    at,
  }),
  /**
   * A person's (or Pea's) field change on Place `id`: each named field set to its value, or reset
   * (`null`; a field whose default is `null` resets either way). `on` is the document the person saw the Place on and `basis` the length of the Save As
   * journal their window had seen: the host saves the patch while the row is on `on`, as the Save
   * Ases after `basis` renamed it, and refuses it `moved` otherwise. A patch never moves a Place.
   */
  z.strictObject({
    kind: z.literal("patch-place"),
    reads: placeReads,
    id: placeId,
    on: documentKeySchema.nullable(),
    basis: counter,
    patch: z.record(z.string().min(1).max(128), jsonValue),
    at,
  }),
  z.strictObject({ kind: z.literal("close-place"), reads: placeReads, id: placeId }),
] as const;
export type PlaceAct = z.infer<(typeof placeActSchemas)[number]>;

export const shellActSchema = z.discriminatedUnion("kind", [
  ...placeActSchemas,
  z.strictObject({ kind: z.literal("select-thread"), reads, thread: z.string().min(1).nullable() }),
  z.strictObject({
    kind: z.literal("see"),
    reads,
    items: z
      .array(z.strictObject({ id: z.string().min(1), revision: counter }))
      .min(1)
      .max(200),
  }),
  /** The person saw one chat's reply (or dismissed its card): the chat is read through its run. */
  z.strictObject({
    kind: z.literal("read-replies"),
    reads: z.strictObject({}),
    thread: z.string().min(1),
    through: counter,
  }),
]);
export type ShellAct = z.infer<typeof shellActSchema>;

export const shellActReads = {
  "open-place": [],
  "retarget-place": [],
  "patch-place": [],
  "close-place": [],
  "select-thread": ["Threads"],
  see: ["Runs"],
  "read-replies": [],
  native: ["Inventory"],
} as const satisfies Record<ShellAct["kind"] | "native", readonly ShellDomain[]>;

const placeCommitSchemas = [
  z.strictObject({
    kind: z.literal("place-saved"),
    bases: shellVectorSchema,
    place: placeSchema,
  }),
  z.strictObject({
    kind: z.literal("place-closed"),
    bases: shellVectorSchema,
  }),
] as const;
export type PlaceCommit = z.infer<(typeof placeCommitSchemas)[number]>;

export const shellRefusalCodes = [
  "read-set",
  "stale-basis",
  "stale-revision",
  "stale-fence",
  "closed",
  "ambiguous",
  "missing",
  "place-limit",
  "singleton",
  "open-expired",
  "open-conflict",
  "open-forgotten",
  "moved",
] as const;

export const shellActResultSchema = z.discriminatedUnion("kind", [
  ...placeCommitSchemas,
  z.strictObject({ kind: z.literal("committed"), bases: shellVectorSchema }),
  z.discriminatedUnion("reason", [
    z.strictObject({
      kind: z.literal("refused"),
      reason: z.enum(shellRefusalCodes),
    }),
    z.strictObject({
      kind: z.literal("refused"),
      reason: z.literal("invalid-place-link"),
      error: z.string(),
    }),
  ]),
]);
export type ShellActResult = z.infer<typeof shellActResultSchema>;
export type ShellActRefusal = Extract<ShellActResult, { kind: "refused" }>;
const refusalText = {
  "read-set": "The app needs a fresh reading. Try again.",
  "stale-basis": "The tab list changed. Try again.",
  "stale-revision": "This item changed. Refresh it and try again.",
  "stale-fence": "That document was reopened. Select it again.",
  closed: "That document is not open.",
  ambiguous: "That document is open more than once. Choose which copy to use.",
  missing: "This Place was closed.",
  "place-limit": `This machine keeps ${THREAD_TABS_MAX} Places. Close one first.`,
  singleton: "This tool can only have one Place open.",
  "open-expired": "The host restarted before this tool opened.",
  "open-conflict": "That open request already named a different tool or view.",
  "open-forgotten": "That open request is too old. Open the tool again if you still need it.",
  moved: "This Place moved to another document before your change was saved.",
  "invalid-place-link": "This tool link contains values the tool cannot use.",
} satisfies Record<ShellActRefusal["reason"], string>;
export const shellRefusalText = (reason: ShellActRefusal["reason"]) => refusalText[reason];
export const shellDispatchFenceSchema = z.strictObject({ reads, target: documentActTargetSchema });
export type ShellDispatchFence = z.infer<typeof shellDispatchFenceSchema>;

export const shellOutcomeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("success"), value: z.unknown() }),
  z.strictObject({ kind: z.literal("failure"), error: z.string() }),
]);
export const shellFrameSchema = z.strictObject({
  domain,
  hostStart: z.uuid().optional(),
  basis: shellBasisSchema,
  vector: shellVectorSchema,
  outcome: shellOutcomeSchema,
});
export type ShellFrame = z.infer<typeof shellFrameSchema>;
export const shellTransferSchema = z.strictObject({
  kind: z.enum(["full", "delta"]),
  sequence: counter,
  frames: z.array(shellFrameSchema).min(1).max(shellDomains.length),
});
export type ShellTransfer = z.infer<typeof shellTransferSchema>;
export type ShellCut = Readonly<Record<ShellDomain, ShellFrame>>;
