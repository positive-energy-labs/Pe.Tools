import { z } from "zod";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";
import { sdkSessionReferenceSchema } from "./sdk-session.ts";

export const browserAgentPath = "/pe/browser/agent";
export const browserHandoffPath = "/pe/browser/handoff";
export const browserHandbackPath = "/pe/browser/handback";
export const browserSignOutPath = "/pe/browser/sign-out";
export const browserSignOutResult = z.object({ ok: z.boolean(), text: z.string() });

const url = z
  .url({ protocol: /^https?$/ })
  .refine((value) => {
    const { username, password } = new URL(value);
    return !username && !password;
  }, "Use an HTTP(S) URL without credentials.")
  .max(4096);
const target = z.union([
  z.string().min(1).max(500).describe("A CSS selector"),
  z.strictObject({ role: z.string().optional(), name: z.string().min(1).max(500) }),
]);
const revitPane = z.strictObject({
  sdkSession: sdkSessionReferenceSchema.describe(
    "The SDK session from a Revit window observation.",
  ),
  documentKey: documentKeySchema.describe(
    "Exact key of the open model shown in the PE Tools pane.",
  ),
});
export type RevitPaneSelector = z.infer<typeof revitPane>;

/** Private messages between the registered Pe.App view, its current Page and the host. */
export const paneControlSchema = z.strictObject({
  id: z.uuid(),
  key: z.string().startsWith("script:").max(512),
  name: z.string().min(1).max(240),
  document: documentActTargetSchema,
  input: z.record(z.string(), z.json()),
  mode: z.enum(["safe", "full"]).optional(),
  sourceRevision: z.hash("sha256"),
});
export const panePresentationSchema = z.strictObject({
  load: z.uuid(),
  document: documentKeySchema,
  controls: z.array(paneControlSchema).max(80),
  confirmation: z.uuid().optional(),
});
export const paneSyncSchema = panePresentationSchema.extend({
  navigation: z.string().min(1).max(4096),
});
export const paneIntentSchema = z.strictObject({
  id: z.uuid(),
  load: z.uuid(),
  control: paneControlSchema,
  confirmation: z.uuid().optional(),
});
export const paneIntentQuery = "paneIntent";
export type PaneIntent = z.infer<typeof paneIntentSchema>;
export type PanePresentation = z.infer<typeof panePresentationSchema>;
export type PaneSync = z.infer<typeof paneSyncSchema>;

export const browserInputs = {
  open: z
    .strictObject({ url: url.optional(), revitPane: revitPane.optional() })
    .refine(
      (input) => (input.url === undefined) !== (input.revitPane === undefined),
      "Pass either a website URL or a Revit pane.",
    ),
  snapshot: z.strictObject({}),
  act: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("navigate"), url }),
    z.strictObject({ action: z.literal("click"), target }),
    z.strictObject({ action: z.literal("type"), target, text: z.string().max(4000) }),
  ]),
  takeover: z.strictObject({ reason: z.enum(["sign-in", "manual step"]) }),
  resume: z.strictObject({}),
  close: z.strictObject({}),
};
export const browserCommand = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("open"), input: browserInputs.open }),
  z.strictObject({ kind: z.literal("snapshot"), input: browserInputs.snapshot }),
  z.strictObject({ kind: z.literal("act"), input: browserInputs.act }),
  z.strictObject({ kind: z.literal("takeover"), input: browserInputs.takeover }),
  z.strictObject({ kind: z.literal("resume"), input: browserInputs.resume }),
  z.strictObject({ kind: z.literal("close"), input: browserInputs.close }),
]);
export type BrowserCommand = z.infer<typeof browserCommand>;

export const personHasControl = "the person has control";
export const agentHasControl = "the agent has control";
export const handedBack = "handed back";
export const browserHandoff = z.object({
  state: z.literal(personHasControl),
  handoff: z.uuid(),
  thread: z.string().min(1),
  reason: browserInputs.takeover.shape.reason,
});
export type BrowserHandoff = z.infer<typeof browserHandoff>;
export const browserHandoffRequest = browserHandoff.pick({ handoff: true, thread: true });
export const browserHandoffLookup = z.union([
  browserHandoffRequest.strict(),
  z.strictObject({ thread: z.string().min(1), turn: z.string().min(1) }),
]);
export const browserHandoffAction = browserHandoffRequest.extend({
  action: z.enum(["focus", "stop"]),
});
export const browserHandoffState = z.object({
  state: z.enum([personHasControl, handedBack, agentHasControl, "closed"]),
});
export const browserHandoffReading = z.discriminatedUnion("state", [
  z.object({ state: z.literal("closed"), reason: z.literal("expired").optional() }),
  z.object({
    state: z.enum([personHasControl, handedBack]),
    request: browserHandoff,
  }),
]);
