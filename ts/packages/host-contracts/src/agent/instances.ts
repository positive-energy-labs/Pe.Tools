import { z } from "zod";
import { nativeProcessSchema } from "./action-receipts.ts";
import { documentActTargetSchema } from "./document-key.ts";
import {
  holdingsReadingSchema,
  sdkMachineReadingSchema,
  sdkSessionReadingSchema,
} from "./reading.ts";
import { sdkSessionSelectionSchema, type SdkSessionSelection } from "./sdk-session.ts";

/** Owner selects foreground or background only. Add-ins are an independent choice. */
export const instancesStartSchema = z.strictObject({
  year: z.string().regex(/^20\d{2}$/),
  owner: z.enum(["you", "pea"]),
  addins: z.enum(["on", "off"]),
});
export type InstancesStart = z.infer<typeof instancesStartSchema>;

/** APS version identity, selected explicitly; a cloud model GUID alone is not a baseline. */
export const cloudVersionSchema = z.strictObject({
  projectId: z.string().regex(/^b\.[0-9a-f-]{36}$/i),
  itemId: z.string().min(1),
  versionId: z.string().regex(/^urn:adsk\.[^:]+:fs\.file:vf\.[^?]+\?version=\d+$/),
});

const openOptions = {
  source: z.string().trim().min(1),
  upgrade: z.boolean().optional(),
  links: z.enum(["allow", "refuse"]).optional(),
};
const newRevit = z.strictObject({ start: instancesStartSchema });

/** Only a new process may open a disposable copy. No template, reload or connected fallback. */
export const instancesLaunchSchema = z.union([
  z.strictObject({
    ...openOptions,
    into: newRevit,
    copy: z.literal(true),
    cloudVersion: cloudVersionSchema.optional(),
    detach: z.literal(true).optional(),
  }),
  z
    .strictObject({
      ...openOptions,
      into: z.union([z.strictObject({ session: sdkSessionSelectionSchema }), newRevit]),
      copy: z.literal(false).optional(),
      template: z.boolean().optional(),
      detach: z.boolean().optional(),
      reload: documentActTargetSchema.optional(),
    })
    .refine(
      ({ into, copy, template }) =>
        !("start" in into) || into.start.owner !== "pea" || template || copy === false,
      "Choose copy true for a disposable copy or false to open the original in the background.",
    ),
]);
export type InstancesLaunch = z.infer<typeof instancesLaunchSchema>;

const sessionInput = z.strictObject({
  session: z.strictObject({ selection: sdkSessionSelectionSchema, process: nativeProcessSchema }),
});
/** Unsaved work has no default: the caller keeps or discards it, every time. */
const unsaved = z.enum(["keep", "discard"]);
/** Workshared ownership on the way out: all returns every borrow to central, none keeps them. */
const release = z.enum(["none", "all"]);
/** Where a save writes: in place, a Save As to a new file, or a synchronize with central. */
const saveTo = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("self") }),
  z.strictObject({
    /**
     * Revit's Save As: the open document becomes `out` (create-only, never over a file) and stays
     * the same lifetime; the file it came from keeps its last save.
     */
    kind: z.literal("save-as"),
    out: z.string().trim().min(1),
    /** From a workshared model: preserve keeps a detached central, strip an independent copy. */
    worksets: z.enum(["preserve", "strip"]).optional(),
  }),
  z.strictObject({ kind: z.literal("central"), comment: z.string().max(30_000).optional() }),
]);

/**
 * `needs` is the effect: `document` touches one exact lifetime, `session` every document the
 * session holds. The host resolves the affected lifetimes and admits each through one crossing.
 */
export const instancesActions = {
  "instances.start": {
    catalogEffect: "SessionWrite",
    says: "Start an empty Revit of one installed year. Pea starts it in the background. Revit 2026 uses private add-ins by default. Set addins on to load all add-ins. The receipt is the SDK envelope.",
    dirties: ["sdk"],
    needs: "nothing",
    effect: "command",
    input: instancesStartSchema,
  },
  "instances.open": {
    catalogEffect: "SessionWrite",
    says: "Open a path, cld:// model or recent:title into a session or new Revit. Use copy:true with into.start for a disposable local file or an immutable cld:// cloudVersion. Revit opens only the copy, with detach for projects. No reload or template with copy. For a background file open explicitly choose copy:true or copy:false (original). Save As to keep a separate result. Inspect the receipt before retrying an incomplete open.",
    dirties: ["sdk"],
    needs: "nothing",
    effect: "command",
    input: instancesLaunchSchema,
  },
  "instances.restart": {
    catalogEffect: "SessionWrite",
    says: "Restart the explicitly supplied session incarnation, keeping (saving first and refusing unsaveable documents) or discarding unsaved changes as the caller chose, then reopening saved sources.",
    dirties: ["sdk"],
    needs: "session",
    effect: "command",
    input: sessionInput.extend({ unsaved }),
  },
  "instances.stop": {
    catalogEffect: "SessionWrite",
    says: "Stop the explicitly supplied session incarnation, keeping or discarding unsaved changes as the caller chose.",
    dirties: ["sdk"],
    needs: "session",
    effect: "command",
    input: sessionInput.extend({ force: z.boolean().default(false), unsaved }),
  },
  "instances.reset": {
    catalogEffect: "SessionWrite",
    says: "Recover a stuck session incarnation: dismiss its windows, cancel its operations, close its documents keeping or discarding unsaved work, and restart it if still blocked (or always, with restart).",
    dirties: ["sdk"],
    needs: "session",
    effect: "command",
    input: sessionInput.extend({
      unsaved,
      release: release.optional(),
      restart: z.boolean().default(false),
    }),
  },
  "instances.dialogs": {
    catalogEffect: "SessionWrite",
    says: "Dismiss one window of the session incarnation by the handle a dialogs reading just listed.",
    dirties: ["sdk"],
    needs: "session",
    effect: "command",
    input: sessionInput.extend({ hwnd: z.string().trim().min(1) }),
  },
  "instances.save": {
    catalogEffect: "SessionWrite",
    says: "Save the explicitly supplied document lifetime in place, by Save As to a new file (the open document then lives at that file and the old file keeps its last save), or by synchronizing with central, optionally returning its workshared ownership.",
    dirties: ["sdk"],
    needs: "document",
    effect: "command",
    input: sessionInput.extend({
      document: documentActTargetSchema,
      to: saveTo,
      release: release.optional(),
    }),
  },
  "instances.close": {
    catalogEffect: "SessionWrite",
    says: "Close the explicitly supplied document lifetime (its key and fence), keeping or discarding unsaved changes as the caller chose.",
    dirties: ["sdk"],
    needs: "document",
    effect: "command",
    input: sessionInput.extend({ document: documentActTargetSchema, unsaved }),
  },
} as const;

/**
 * The SDK session an Instances action input addresses: an incarnation's `session.selection`, or a
 * launch's `into.session`. Null for an action that starts a new Revit.
 */
export function instancesSessionSelection(input: unknown): SdkSessionSelection | null {
  const record = (value: unknown) =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  const selected =
    record(record(input)?.session)?.selection ?? record(record(input)?.into)?.session;
  return selected === undefined ? null : sdkSessionSelectionSchema.parse(selected);
}

export const instancesReading = {
  catalogEffect: "Read",
  says: "Read SDK sessions, installed years, recents, documents, visible windows (dialogs), session-journal logs, or op receipts including work outside the host journal. Holdings requires exact session, processStartUtc and document key, returns at most 100 elements with a content-bound cursor; null/failed observations refuse. Logs and ops accept tail (1–500, default 100); the SDK owns their lineage and envelopes.",
  dirties: [],
  needs: "nothing",
  effect: "query",
  input: z.discriminatedUnion("read", [
    sdkMachineReadingSchema.omit({ kind: true }),
    sdkSessionReadingSchema.omit({ kind: true }),
    holdingsReadingSchema.omit({ kind: true }),
  ]),
} as const;
