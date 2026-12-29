import { z } from "zod";
import { nativeProcessSchema } from "./action-receipts.ts";
import { documentActTargetSchema } from "./document-key.ts";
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
    worksets: z.enum(["preserve", "strip"]).optional(),
  }),
  z.strictObject({ kind: z.literal("central"), comment: z.string().max(30_000).optional() }),
]);

export const instancesActions = {
  "instances.start": {
    catalogEffect: "SessionWrite",
    says: "Start an empty Revit of one installed year. Pea starts it in the background. Revit 2026 uses private add-ins by default. Set addins on to load all add-ins. The receipt is the SDK envelope.",
    dirties: ["sdk"],
    needs: "nothing",
    effect: "command",
    input: instancesStartSchema,
  },
  "instances.plan-open": {
    catalogEffect: "Read",
    says: "Say what instances.open would do with this input, and open nothing. Returns the sentence and the plan id. Pass that id as plan to instances.open to have it refused if the answer has changed.",
    dirties: [],
    needs: "nothing",
    effect: "query",
    input: instancesLaunchSchema,
  },
  "instances.open": {
    catalogEffect: "SessionWrite",
    native: ["instances.inspect-copy"],
    says: "Open a path, cld:// model or recent:title into a session or new Revit. Use copy:true with into.start for a disposable local file or an immutable cld:// cloudVersion. Revit inspects the copy and detaches workshared projects. No reload or template with copy. For a background file open explicitly choose copy:true or copy:false (original). detach:true opens a local project detached from central. A cloud model needs unsynced: keep opens this computer's copy with work never synchronized, discard drops that work and opens the latest from the cloud. The receipt's plan says what was done. Save As to keep a separate result. Inspect the receipt before retrying an incomplete open.",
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
  "instances.answer": {
    catalogEffect: "SessionWrite",
    says: 'Answer a Revit dialog: when Revit is stuck on a window, popup or prompt, press one of its buttons by name, or close it. Works on any Revit on this computer, also one a person started or one still starting. To approve the unsigned add-in security prompt for a Pe.Tools add-in (addin.ours is true), press Always Load. Closing that prompt does not load the add-in. Copy hwnd, the button text and process from op:instances.read {read:"dialogs"}, and select a Revit without a session by pid. The receipt gives the window\'s title and text, the answer sent, whether the window disappeared, and the windows that remain.',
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

export function instancesSessionSelection(input: unknown): SdkSessionSelection | null {
  const record = (value: unknown) =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  const selected =
    record(record(input)?.session)?.selection ?? record(record(input)?.into)?.session;
  return selected === undefined ? null : sdkSessionSelectionSchema.parse(selected);
}

export const instancesReading = {
  catalogEffect: "Read",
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
