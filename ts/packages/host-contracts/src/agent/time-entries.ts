import { z } from "zod";
import type { shellActivity } from "./shell-activity.ts";

/** The Current `time::log-entry` vocabularies (wave/T2/tc-contract.json, read through tc_find). */
export const timeActivitySchema = z.enum([
  "pm",
  "m-design",
  "m-loads",
  "e-design",
  "p-design",
  "coordination",
  "qaqc",
  "ca",
  "general",
]);
export const timeCategorySchema = z.enum([
  "leave-admin",
  "training",
  "internal-meetings",
  "team-social",
  "admin",
  "business-dev",
]);
export const timeUnbilledSchema = z.enum(["contract", "e-and-o", "pro-bono", "other"]);

const day = z.iso.date();
const zone = z
  .string()
  .min(1)
  .max(64)
  .refine((name) => {
    try {
      return (
        new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone === name
      );
    } catch {
      return false;
    }
  }, "Expected a canonical IANA time zone");
/** Whole hundredths of an hour, exactly: 0.01 to 24. A value finer than that is refused, never
 * rounded, so the hours shown are the hours sent. */
export const isTimeHours = (value: number) =>
  Number.isFinite(value) && value >= 0.01 && value <= 24 && Math.round(value * 100) / 100 === value;
const hours = z.number().refine(isTimeHours, "Whole hundredths of an hour, 0.01 to 24");
// No transformation: The Current receives the line exactly as typed, a single token.
const line = z.string().regex(/^\S{1,128}$/, "One line id, no spaces");
const detail = z.string().max(500);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ms = z.int().nonnegative().max(8_640_000_000_000_000);
/** A band mark (`activityMarkId`) or a staged context id. */
const basisId = z.string().min(1).max(128);

/** Exactly the arguments The Current's `time::log-entry` receives. Delivery sends these bytes.
 * An entry is billed to a line or filed under a category, never both or neither. */
export const timeLogEntrySchema = z
  .strictObject({
    day,
    hours,
    activity: timeActivitySchema,
    line: line.optional(),
    category: timeCategorySchema.optional(),
    detail: detail.optional(),
    unbilledReason: timeUnbilledSchema.optional(),
  })
  .refine((entry) => (entry.line === undefined) !== (entry.category === undefined), {
    message: "A line or a category, not both",
  });

/** A logical entry's own identity: random, kept through edits, reorder, context changes, rebuild
 * and restart, and never derived from its contents, so two intentionally equal rows stay two. */
const entryKey = z.string().regex(/^e[0-9a-z]{16}$/, "An entry key");
export const newTimeEntryKey = () =>
  "e" +
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => (b % 36).toString(36)).join("");

/** What the person edits. `measured` is Host provenance: a save cannot set or change it. */
const editable = {
  key: entryKey,
  hours,
  activity: timeActivitySchema.nullable(),
  line: line.nullable(),
  category: timeCategorySchema.nullable(),
  detail,
  unbilledReason: timeUnbilledSchema.nullable(),
  basis: z.array(basisId).max(200),
};
export const timeDraftEntryInputSchema = z.strictObject(editable);
export const timeDraftEntrySchema = z.strictObject({
  ...editable,
  measured: z.strictObject({ ms, app: z.string().min(1).max(128) }).nullable(),
});

/** The activity read a draft was built from. Durations come only from its attention partition. */
export const timeEvidenceSchema = z.strictObject({
  fromMs: ms,
  toMs: ms,
  asOfMs: ms,
  /** Tray time is settled only through here; later attention is unknown, never attributed. */
  trayCutoffMs: ms,
  version: digest,
  truncated: z.boolean(),
  foregroundMs: ms,
  excludedMs: ms,
  unknownMs: ms,
  conflictMs: ms,
  syncs: z.int().nonnegative(),
  activity: z.enum(["retained-only", "evicted"]),
  hostFacts: z.enum(["retained-only", "gap"]),
  /** Measured foreground per application, largest first, and what the Host's first entries claim
   * for it. Each entry is rounded down to whole hundredths of an hour; an application under
   * 0.01 h, beyond the 64th or past 24 h keeps the rest here, unallocated and visible. */
  apps: z.array(z.strictObject({ app: z.string().min(1).max(128), ms, drafted: ms })).max(512),
  /** Foreground of applications beyond the 512 listed. */
  otherAppsMs: ms,
});

/** The verified private processor, exactly as p3's trusted plugin seam names it
 * (wave/T1/p3/private-contract.md). The approval id is a version of that binding, never a
 * credential: any change to provider, model, origin, certificate or verification changes it. */
export const timeAssistDestinationSchema = z.strictObject({
  approvalId: digest,
  provider: z.literal("aperture-claude"),
  model: z.string().regex(/^claude-[a-zA-Z0-9._-]{1,120}$/),
  endpointOrigin: z
    .string()
    .max(256)
    .refine((value) => {
      const url = URL.parse(value);
      return url?.protocol === "https:" && url.origin === value;
    }, "One exact HTTPS origin"),
  expiresAtMs: ms,
});

/** What the person approved for one provider-assisted draft, kept only in this private store.
 * The draft keeps it through edits; a local rebuild clears it. */
export const timeDraftAssistSchema = z.strictObject({
  ...timeAssistDestinationSchema.shape,
  promptVersion: z.string().min(1).max(64),
  /** sha256 of the exact prompt sent. */
  inputDigest: digest,
  /** Context ids the prompt carried: the stored selection of the revision the person approved. */
  contextIds: z.array(z.uuid()).max(40),
  /** Foreground intervals beyond the prompt's bound; their time could not be cited. */
  intervalsOmitted: z.int().nonnegative(),
  /** Foreground already covered, interval by interval, by entries sent earlier; never offered. */
  sentMs: ms,
  /** Applications where an entry sent earlier covers time that no longer matches its recorded
   * intervals. None of their time was offered: the person reviews it. */
  reviewOnly: z.array(z.strictObject({ app: z.string().min(1).max(128), ms })).max(512),
});

export const timeDraftSchema = z.strictObject({
  day,
  zone,
  revision: z.int().positive(),
  digest,
  createdAt: ms,
  updatedAt: ms,
  evidence: timeEvidenceSchema,
  entries: z.array(timeDraftEntrySchema).max(64),
  contextIds: z.array(z.uuid()).max(40),
  /** The Host's first draft, kept so acceptance can count corrections without a diff store. */
  initial: z.array(timeDraftEntrySchema).max(64),
  /** Set when a verified private processor drafted `initial`; null for a local draft. */
  assist: timeDraftAssistSchema.nullable(),
});

export const timeContextSourceSchema = z.enum([
  "mail",
  "calendar",
  "meeting",
  "chat",
  "drive",
  "note",
]);
const contextItemInput = {
  source: timeContextSourceSchema,
  at: ms.optional(),
  label: z.string().trim().min(1).max(120),
  excerpt: z.string().max(1000),
  ref: z.string().max(512).optional(),
};
export const timeContextItemSchema = z.strictObject({
  id: z.uuid(),
  day,
  ...contextItemInput,
  stagedAt: ms,
  from: z.strictObject({ thread: z.string().min(1), turn: z.string().min(1) }),
});

export const timeAcceptanceSchema = z
  .strictObject({
    acceptanceId: z.uuid(),
    day,
    zone,
    revision: z.int().positive(),
    draftDigest: digest,
    payload: z.array(timeLogEntrySchema).min(1).max(64),
    /** The entry key of each payload item, in order. */
    keys: z.array(entryKey).min(1).max(64),
    payloadDigest: digest,
    acceptedAt: ms,
    corrections: z.strictObject({
      added: z.int().nonnegative(),
      removed: z.int().nonnegative(),
      changed: z.int().nonnegative(),
    }),
    replaces: z.uuid().nullable(),
  })
  .refine(
    ({ keys, payload }) => keys.length === payload.length && new Set(keys).size === keys.length,
    "One distinct entry key per accepted entry",
  );

/** Where The Current would put a proposal, as the delivery adapter read it live. */
export const timeDestinationSchema = z.strictObject({
  person: z.string().min(1).max(256),
  label: z.string().min(1).max(256),
  week: z.string().min(1).max(16),
});
/** A proposal is not a posted entry: The Current posts only after the person's own yes there. */
export const timeOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("proposed"), proposalId: z.string().min(1).max(256) }),
  z.strictObject({ state: z.literal("ambiguous") }),
  z.strictObject({ state: z.literal("refused") }),
]);
/** A read-only lookup by the reservation's own key. Proposed means The Current holds the
 * proposal; its decision lives there. Ambiguous means not found or not checkable, which never
 * proves a lost request did not arrive. */
export const timeReceiptSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("proposed"), proposalId: z.string().min(1).max(256) }),
  z.strictObject({ state: z.literal("ambiguous") }),
]);
/** The Current's proposal key: `pe:time:<day>:<entry>#<attempt>@<args digest>`. */
const deliveryKey = z.string().regex(/^[A-Za-z0-9:._#@-]{1,128}$/);
/** One send of one logical entry, written before any external call and never re-sent. Complete on
 * its own: the exact arguments, recipient and key stay readable for lookup after the draft or the
 * acceptance changes, so an entry's delivery history never depends on the editable draft. While a
 * row is proposing, ambiguous or proposed it blocks every further send of that entry; only a
 * refusal (The Current holds nothing) opens a next attempt. */
export const timeDeliverySchema = z.strictObject({
  key: deliveryKey,
  day,
  entry: entryKey,
  attempt: z.int().positive().max(9999),
  args: timeLogEntrySchema,
  /** Provenance only: the acceptance this send was confirmed from. */
  acceptanceId: z.uuid(),
  ...timeDestinationSchema.shape,
  state: z.enum(["proposing", "proposed", "ambiguous", "refused"]),
  proposalId: z.string().min(1).max(256).nullable(),
  reservedAt: ms,
  finishedAt: ms.nullable(),
});

export const timeDayRequestSchema = z.strictObject({ day, zone });
export const timeDraftRequestSchema = z.strictObject({ day, zone, replace: digest.optional() });
export const timeDraftSaveSchema = z.strictObject({
  day,
  zone,
  baseDigest: digest,
  entries: z.array(timeDraftEntryInputSchema).max(64),
  contextIds: z.array(z.uuid()).max(40),
});
export const timeAcceptRequestSchema = z.strictObject({ day, zone, digest });
export const timeDayStateSchema = z.strictObject({
  day,
  zone,
  window: z.strictObject({ fromMs: ms, toMs: ms }),
  draft: timeDraftSchema.nullable(),
  context: z.array(timeContextItemSchema).max(512),
  acceptance: timeAcceptanceSchema.nullable(),
  /** Every send for this day, oldest first, whatever the draft or acceptance now says. */
  deliveries: z.array(timeDeliverySchema).max(4096),
});
export const timeAcceptResultSchema = z.strictObject({
  state: timeDayStateSchema,
  acceptance: timeAcceptanceSchema,
});

export const timeProposeInspectSchema = z.strictObject({ acceptanceId: z.uuid(), zone });
export const timeProposeInspectResultSchema = z.strictObject({
  destination: timeDestinationSchema,
  acceptance: timeAcceptanceSchema,
});
/** The person confirms every field they were shown, for one entry at a time. */
export const timeProposeSchema = z.strictObject({
  acceptanceId: z.uuid(),
  day,
  zone,
  payloadDigest: digest,
  entry: entryKey,
  ...timeDestinationSchema.shape,
});
/** A lookup names the send by its own key, independent of any later draft or acceptance. */
export const timeProposeStatusSchema = z.strictObject({ key: deliveryKey, zone });
export const timeProposeResultSchema = z.strictObject({
  outcome: timeOutcomeSchema,
  state: timeDayStateSchema,
});
export const timeProposeStatusResultSchema = z.strictObject({
  receipt: timeReceiptSchema,
  state: timeDayStateSchema,
});

/** Provider-assisted drafting. Local-browser only, never discoverable, never automatic. */
export const timeAssistCheckSchema = z.strictObject({});
export const timeAssistCheckResultSchema = z.strictObject({
  destination: timeAssistDestinationSchema.nullable(),
});
/** One explicit use: the person saw `approved` and asked for this one call. The Host takes the
 * evidence window and the context selection from the stored revision `replace`, never from here. */
export const timeAssistRequestSchema = z.strictObject({
  day,
  zone,
  replace: digest,
  approved: timeAssistDestinationSchema,
});
export const timeAssistCancelSchema = z.strictObject({ day });
export const timeAssistCancelResultSchema = z.strictObject({ cancelled: z.boolean() });

export const timeContextStageSchema = z.strictObject({
  day,
  items: z.array(z.strictObject(contextItemInput)).min(1).max(40),
});
/** The only answer staging ever gives. It reveals nothing about activity or drafts. */
export const timeContextStagedSchema = z.strictObject({
  staged: z.int().positive(),
  open: z.string(),
});
export const timeContextStageHelp =
  "Stage mail, calendar, meeting, chat or drive context for the person's private time draft on one local day (YYYY-MM-DD). Write-only: the answer never contains activity, drafts or entries. Ask the person to open the Activity view on their desktop to review it.";

type ActivityRow = z.output<typeof shellActivity.data>["rows"][number];
/** One vocabulary for band marks and draft basis ids. */
export function activityMarkId(row: ActivityRow): string {
  switch (row.source) {
    case "tray":
    case "revit":
    case "sync":
      return `${row.source}:${row.id}`;
    case "attention":
      return `attention:${row.at}`;
    default:
      return `${row.source}:${row.seq}`;
  }
}

export type TimeLogEntry = z.output<typeof timeLogEntrySchema>;
export type TimeDraftEntry = z.output<typeof timeDraftEntrySchema>;
export type TimeDraft = z.output<typeof timeDraftSchema>;
export type TimeEvidence = z.output<typeof timeEvidenceSchema>;
export type TimeContextItem = z.output<typeof timeContextItemSchema>;
export type TimeAcceptance = z.output<typeof timeAcceptanceSchema>;
export type TimeDayState = z.output<typeof timeDayStateSchema>;
export type TimeDestination = z.output<typeof timeDestinationSchema>;
export type TimeOutcome = z.output<typeof timeOutcomeSchema>;
export type TimeDelivery = z.output<typeof timeDeliverySchema>;
export type TimeReceipt = z.output<typeof timeReceiptSchema>;
export type TimeAssistDestination = z.output<typeof timeAssistDestinationSchema>;
export type TimeDraftAssist = z.output<typeof timeDraftAssistSchema>;
