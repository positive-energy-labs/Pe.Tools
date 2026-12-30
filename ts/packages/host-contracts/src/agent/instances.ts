import { z } from "zod";
import { nativeProcessSchema } from "./action-receipts.ts";
import { documentActTargetSchema } from "./document-key.ts";
import { isCloudSource } from "./documents.ts";
import {
  holdingsReadingSchema,
  sdkMachineReadingSchema,
  sdkSessionReadingSchema,
} from "./reading.ts";
import { sdkSessionSelectionSchema, type SdkSessionSelection } from "./sdk-session.ts";

export const instancesStartSchema = z.strictObject({
  year: z.string().regex(/^20\d{2}$/),
  owner: z.enum(["you", "pea"]),
  addins: z.enum(["on", "off"]),
});
export type InstancesStart = z.infer<typeof instancesStartSchema>;

export const cloudVersionSchema = z.strictObject({
  projectId: z.string().regex(/^b\.[0-9a-f-]{36}$/i),
  itemId: z.string().min(1),
  versionId: z.string().regex(/^urn:adsk\.[^:]+:fs\.file:vf\.[^?]+\?version=\d+$/),
});

const openOptions = {
  source: z.string().trim().min(1),
  upgrade: z.boolean().optional(),
  links: z.enum(["allow", "refuse"]).optional(),
  worksets: z.literal("discard").optional(),
  plan: z.string().min(1).optional(),
};
const newRevit = z.strictObject({ start: instancesStartSchema });

export const openPlanSchema = z.strictObject({ id: z.string().min(1), says: z.string().min(1) });
export type OpenPlan = z.infer<typeof openPlanSchema>;

export const instancesLaunchSchema = z.union([
  z.strictObject({
    ...openOptions,
    into: newRevit,
    copy: z.literal(true),
    cloudVersion: cloudVersionSchema.optional(),
  }),
  z
    .strictObject({
      ...openOptions,
      into: z.union([z.strictObject({ session: sdkSessionSelectionSchema }), newRevit]),
      copy: z.literal(false).optional(),
      template: z.boolean().optional(),
      detach: z.boolean().optional(),
      unsynced: z.enum(["keep", "discard"]).optional(),
      reload: documentActTargetSchema.optional(),
    })
    .refine(
      ({ into, copy, template }) =>
        !("start" in into) || into.start.owner !== "pea" || template || copy === false,
      "Choose copy true for a disposable copy or false to open the original in the background.",
    )
    .refine(
      ({ worksets, reload, template, source }) =>
        !worksets || (!reload && !template && !isCloudSource(source)),
      "Discarding worksets is not supported for reload, template, or cloud opens.",
    )
    .refine(
      ({ worksets, detach }) => !worksets || detach === true,
      "Add detach: true to discard worksets when opening a file.",
    ),
]);

const sessionInput = z.strictObject({
  session: z.strictObject({ selection: sdkSessionSelectionSchema, process: nativeProcessSchema }),
});
const dialogInput = sessionInput.extend({ hwnd: z.string().trim().min(1) });
const unsaved = z.enum(["keep", "discard"]);
const release = z.enum(["none", "all"]);
const saveTo = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("self") }),
  z.strictObject({
    kind: z.literal("save-as"),
    out: z.string().trim().min(1),
    worksets: z.literal("preserve").optional(),
  }),
  z.strictObject({ kind: z.literal("central"), comment: z.string().max(30_000).optional() }),
]);

export const instancesActions = {
  "instances.start": {
    catalogEffect: "SessionWrite",
    title: "Start another Revit",
    finds: [
      "start revit",
      "launch revit",
      "open revit",
      "another revit",
      "second revit",
      "new revit",
      "background revit",
      "revit version",
      "year",
    ],
    says: "Start an empty Revit of one installed year. Pea starts it in the background. Revit 2026 uses private add-ins by default. Set addins on to load all add-ins. The receipt is the SDK envelope.",
    dirties: ["sdk"],
    needs: "nothing",
    effect: "command",
    input: instancesStartSchema,
  },
  "instances.plan-open": {
    catalogEffect: "Read",
    title: "Check what opening a model would do",
    finds: [
      "before opening",
      "what would opening do",
      "unsynced work",
      "local copy",
      "is it safe to open",
      "will it upgrade",
      "dry run open",
    ],
    says: "Say what instances.open would do with this input, and open nothing. Returns the sentence and the plan id. Pass that id as plan to instances.open to have it refused if the answer has changed.",
    dirties: [],
    needs: "nothing",
    effect: "query",
    input: instancesLaunchSchema,
  },
  "instances.open": {
    catalogEffect: "SessionWrite",
    native: ["instances.inspect-copy"],
    title: "Open a model, a copy of it, or a cloud model",
    finds: [
      "open",
      "open model",
      "open file",
      "open project",
      "rvt",
      "cloud model",
      "acc",
      "bim 360",
      "older version",
      "previous version",
      "copy",
      "throwaway copy",
      "scratch copy",
      "sandbox",
      "duplicate",
      "detach",
      "detach from central",
      "without touching central",
      "try something",
      "experiment",
      "mess with",
      "wreck",
      "recent",
      "local file",
      "won't open",
      "links are missing",
      "get me into the job",
      "live model",
    ],
    says: "Open a path, cld:// model or recent:title into a session or new Revit. Use copy:true with into.start for a disposable local file or an immutable cld:// cloudVersion. Revit inspects the copy and detaches workshared projects. No reload or template with copy. For a background file open explicitly choose copy:true or copy:false (original). detach:true opens a local project detached from central. Add worksets:\"discard\" (with copy:true or detach:true) to drop worksets for rehearsing or saving an ordinary file from a workshared model. A cloud model needs unsynced: keep opens this computer's copy with work never synchronized, discard drops that work and opens the latest from the cloud. The receipt's plan says what was done. Save As to keep a separate result. Inspect the receipt before retrying an incomplete open.",
    dirties: ["sdk"],
    needs: "nothing",
    effect: "command",
    input: instancesLaunchSchema,
  },
  "instances.restart": {
    catalogEffect: "SessionWrite",
    title: "Restart Revit",
    finds: [
      "restart",
      "reboot revit",
      "relaunch",
      "reopen revit",
      "start over",
      "crashed",
      "turn it off and on",
      "slow",
      "eating memory",
      "without losing work",
    ],
    says: "Restart the explicitly supplied session incarnation, keeping (saving first and refusing unsaveable documents) or discarding unsaved changes as the caller chose, then reopening saved sources. The restarted Revit has a new session id, and the answer names every document that did not reopen, with the reason. A disposable copy is thrown away either way, with its edits, saved or not: Save As first to keep them.",
    dirties: ["sdk"],
    needs: "session",
    effect: "command",
    input: sessionInput.extend({ unsaved }),
  },
  "instances.stop": {
    catalogEffect: "SessionWrite",
    title: "Quit Revit",
    finds: ["quit", "exit revit", "stop revit", "shut down revit", "kill revit", "close revit"],
    says: "Stop the explicitly supplied session incarnation, keeping (saving first) or discarding unsaved changes as the caller chose. When keep cannot save a document, the stop is refused, also with force, and the refusal names it. A disposable copy is thrown away either way, with its edits, saved or not: Save As first to keep them.",
    dirties: ["sdk"],
    needs: "session",
    effect: "command",
    input: sessionInput.extend({ force: z.boolean().default(false), unsaved }),
  },
  "instances.reset": {
    catalogEffect: "SessionWrite",
    title: "Unstick a frozen Revit",
    finds: [
      "frozen",
      "froze",
      "stuck",
      "hung",
      "hanging",
      "not responding",
      "unresponsive",
      "locked up",
      "spinning",
      "nothing clicks",
      "sitting there",
      "not doing anything",
      "unstick",
      "unfreeze",
      "recover revit",
      "busy",
    ],
    says: "Recover a stuck session incarnation: dismiss its windows, cancel its operations, close its documents keeping or discarding unsaved work, and restart it if still blocked (or always, with restart). A disposable copy is thrown away either way, with its edits, saved or not: Save As first to keep them.",
    dirties: ["sdk"],
    needs: "session",
    effect: "command",
    input: sessionInput.extend({
      unsaved,
      release: release.optional(),
      restart: z.boolean().default(false),
    }),
  },
  "instances.answer": {
    catalogEffect: "SessionWrite",
    title: "Answer a Revit popup",
    finds: [
      "popup",
      "pop-up",
      "dialog",
      "window",
      "message box",
      "prompt",
      "blocking revit",
      "security",
      "unsigned add-in",
      "addin",
      "always load",
      "dismiss",
      "clear",
      "click ok",
      "press",
      "button",
      "waiting on me",
      "asks me to approve",
      "every morning",
      "stuck",
      "revit is stuck",
      "approve add-in",
      "load once",
      "close the popup",
      "answer",
    ],
    says: 'Answer a Revit dialog: when Revit is stuck on a window, popup or prompt, press one of its buttons by name, or close it. Works on any Revit on this computer, also one a person started or one still starting. To approve an unsigned add-in security prompt for Pe.Tools (addin.ours is true), press Always Load; closing it leaves that add-in unloaded. Copy hwnd, button text and process from op:instances.read {read:"dialogs"}, and select a Revit without a session by pid.',
    dirties: ["sdk"],
    needs: "session",
    effect: "command",
    input: z.union([
      dialogInput.extend({ press: z.string().trim().min(1) }),
      dialogInput.extend({ close: z.literal(true) }),
    ]),
  },
  "instances.save": {
    catalogEffect: "SessionWrite",
    title: "Save or sync a model",
    finds: [
      "save",
      "save as",
      "sync",
      "synchronize",
      "sync with central",
      "central",
      "relinquish",
      "save to central",
      "sync and close",
      "give up worksets",
      "comment",
      "keeps asking me to sync",
    ],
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
    title: "Close a model",
    finds: [
      "close",
      "close the model",
      "close file",
      "close project",
      "close without saving",
      "discard changes",
      "done with this model",
    ],
    says: "Close the explicitly supplied document lifetime (its key and fence), keeping or discarding unsaved changes as the caller chose. A disposable copy is thrown away either way, with its edits, saved or not: Save As first to keep them.",
    dirties: ["sdk"],
    needs: "document",
    effect: "command",
    input: sessionInput.extend({ document: documentActTargetSchema, unsaved }),
  },
} as const;

export function instancesSessionSelection(input: unknown): SdkSessionSelection | null {
  const record = (value: unknown) =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  const selected =
    record(record(input)?.session)?.selection ?? record(record(input)?.into)?.session;
  return selected === undefined ? null : sdkSessionSelectionSchema.parse(selected);
}

export const instancesReading = {
  catalogEffect: "Read",
  title: "See Revit sessions, popups, worksharing and logs",
  finds: [
    "which revit",
    "is revit open",
    "running",
    "installed versions",
    "recent files",
    "open models",
    "popup",
    "dialog",
    "what is blocking revit",
    "who has it checked out",
    "checked out",
    "borrowed",
    "owner",
    "who owns",
    "can't edit",
    "workset",
    "editable",
    "worksharing",
    "revit log",
    "journal",
    "frozen",
    "stuck",
    "loading",
    "splash screen",
    "what is it doing",
    "is something waiting on me",
    "sitting there",
    "nothing is happening",
    "keeps asking me to sync",
  ],
  says: "Read SDK sessions, installed years, recents, documents, dialogs, session-journal logs, or op receipts including work outside the host journal. Holdings requires exact session, processStartUtc and document key, returns at most 100 elements with a content-bound cursor; null/failed observations refuse. Logs and ops accept tail (1–500, default 100); the SDK owns their lineage and envelopes. Dialogs lists the windows, popups and prompts Revit is stuck on, with text, buttons and the process that op:instances.answer takes to press one. It works on any Revit by id or pid, also one still starting; dialogs null means it could not look, and dialogsUnread says why.",
  dirties: [],
  needs: "nothing",
  effect: "query",
  input: z.discriminatedUnion("read", [
    sdkMachineReadingSchema.omit({ kind: true }),
    sdkSessionReadingSchema.omit({ kind: true }),
    holdingsReadingSchema.omit({ kind: true }),
  ]),
} as const;
