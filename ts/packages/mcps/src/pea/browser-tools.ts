import { browserAgentPath, browserInputs } from "@pe/agent-contracts/browser";
import { contextFetch, invocationContext } from "@pe/runtime/context";
import { createTool } from "../shared/tool.ts";
import { peaHostBaseUrl } from "./capability-tools.ts";

const descriptions = {
  open: "Open a website in Pea's visible browser window. One tab belongs to this turn.",
  snapshot:
    "Read the current browser tab's visible text and accessible controls, without form values.",
  act: "Click, type ordinary text, or navigate in Pea's tab. Use browser_takeover for sign-in, passwords, and codes.",
  takeover:
    "Give the person control of the visible browser. Tell them to finish there and press Hand back to Pea in chat. End this turn.",
  resume:
    "After the person hands back the browser from chat, reclaim the same tab and read its current address.",
  close: "Close the browser window owned by this turn and keep its sign-in profile.",
} satisfies Record<keyof typeof browserInputs, string>;

/** One browser tool, keyed by its literal id so `peaToolLabels` must name each. */
const browserTool = <K extends keyof typeof browserInputs>(kind: K) =>
  createTool({
    id: `browser_${kind}` as const,
    description: descriptions[kind],
    inputSchema: browserInputs[kind],
    async execute(input) {
      const response = await contextFetch(new URL(browserAgentPath, peaHostBaseUrl()), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, input }),
        signal: invocationContext()?.signal,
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
