import { contextFetch } from "@pe/runtime/context";
import { createTool } from "../shared/tool.ts";

import { z } from "zod";
import { documentKeySchema, sdkSessionReferenceSchema } from "@pe/host-contracts/agent";

const browserAgentPath = "/pe/browser/agent";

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

const browserInputs = {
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

const descriptions = {
  open: "Open a website in Pea's visible browser window, or attach to the existing PE Tools pane in controlled Revit. For the pane, use the SDK session from capture_view's window observation and the exact open model's document key.",
  snapshot:
    "Read a website tab's visible text and controls, or list the mounted PE Tools Page's available script buttons.",
  act: "Click, type ordinary text, or navigate in Pea's website tab. In the PE Tools pane, click a listed script button by accessible name. Use browser_takeover for website sign-in, passwords, and codes.",
  takeover:
    "Give the person control of the visible browser. Tell them to finish there and press Hand back to Pea in chat. End this turn.",
  resume:
    "After the person hands back the browser from chat, reclaim the same tab and read its current address.",
  close: "Close this turn's website window or release its attachment to the PE Tools pane.",
} satisfies Record<keyof typeof browserInputs, string>;

/** One browser tool, keyed by its literal id so `peaToolLabels` must name each. */
const browserTool = <K extends keyof typeof browserInputs>(kind: K) =>
  createTool({
    id: `browser_${kind}` as const,
    description: descriptions[kind],
    inputSchema: browserInputs[kind],
    async execute(input, { host }) {
      const response = await contextFetch(new URL(browserAgentPath, host.baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, input }),
        signal: host.signal,
      });
      if (response.status === 403)
        throw new Error("Pea's browser requires a running turn on this computer.");
      const result = await response.json();
      return result?.isError && result.state
        ? { isError: true, text: JSON.stringify(result) }
        : result;
    },
  });

export const browserTools = {
  browser_open: browserTool("open"),
  browser_snapshot: browserTool("snapshot"),
  browser_act: browserTool("act"),
  browser_takeover: browserTool("takeover"),
  browser_resume: browserTool("resume"),
  browser_close: browserTool("close"),
} satisfies Record<`browser_${keyof typeof browserInputs}`, unknown>;
