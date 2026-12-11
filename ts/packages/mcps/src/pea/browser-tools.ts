import { browserAgentPath, browserInputs } from "@pe/host-contracts/agent/browser";
import { contextFetch, invocationContext } from "@pe/runtime/context";
import { createTool } from "../shared/tool.ts";
import { peaHostBaseUrl } from "./capability-tools.ts";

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
