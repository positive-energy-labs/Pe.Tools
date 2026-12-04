import type { BrowserCommand } from "@pe/agent-contracts/browser";
import { gestures, type BrowserPage } from "@pe/browser";
import { z } from "zod";
import type { BrowserProxy } from "./chat-browser-proxy.ts";

export const publicUrl = (raw: string) => {
  const url = URL.parse(raw);
  return url?.protocol === "http:" || url?.protocol === "https:"
    ? url.origin + url.pathname
    : undefined;
};

export async function navigate(page: BrowserPage, url: string, proxy: BrowserProxy) {
  proxy.refusal();
  const result = await page.send("Page.navigate", { url });
  const blocked = proxy.refusal();
  return result.errorText || blocked
    ? { isError: true, text: blocked ?? "The browser could not load that address." }
    : { url: publicUrl(url) };
}

export async function act(
  page: BrowserPage,
  input: Extract<BrowserCommand, { kind: "act" }>["input"],
  proxy: BrowserProxy,
) {
  if (input.action === "navigate") return navigate(page, input.url, proxy);
  const inputGestures = gestures(page, { protectCredentials: true });
  const result =
    input.action === "type"
      ? await inputGestures.type(input.target, input.text)
      : await inputGestures.click(input.target);
  // Never project a value read from a field, including a typing mismatch.
  return {
    outcome: result.outcome,
    url: publicUrl(result.url),
    ...(result.outcome === "blocked" && { reason: result.reason }),
  };
}

export async function snapshot(page: BrowserPage) {
  const { frameTree } = await page.send("Page.getFrameTree");
  const { executionContextId } = await page.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "Pea tab snapshot",
  });
  const report = await page.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: `(${boundedVisibleText.toString()})()`,
    timeout: 500,
    returnByValue: true,
  });
  const nodes = z.array(z.object({ role: z.string().max(32), name: z.string().max(240) })).max(200);
  return { url: publicUrl(frameTree.frame.url), nodes: nodes.parse(report.result.value) };
}

function boundedVisibleText() {
  if (!document.body) return [];
  const roles: Record<string, string> = { A: "link", BUTTON: "button", LABEL: "label" };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ALL);
  const nodes: { role: string; name: string }[] = [];
  for (let scanned = 0; scanned < 1000 && nodes.length < 200; scanned++) {
    const node = walker.nextNode();
    if (!node) break;
    if (!(node instanceof Text)) continue;
    const parent = node.parentElement;
    const name = node.substringData(0, 240).trim();
    if (!parent || !name || parent.closest("script, style, template, [aria-hidden=true]")) continue;
    if (!parent.getClientRects().length || getComputedStyle(parent).visibility !== "visible")
      continue;
    const semantic = parent.closest("[role],a,button,label,h1,h2,h3,h4,h5,h6") ?? parent;
    const role =
      semantic.getAttribute("role")?.slice(0, 32) ??
      roles[semantic.tagName] ??
      (/^H[1-6]$/.test(semantic.tagName) ? "heading" : "text");
    nodes.push({ role, name });
  }
  return nodes;
}
