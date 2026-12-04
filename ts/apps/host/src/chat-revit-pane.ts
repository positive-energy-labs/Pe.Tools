import { attachBrowser, evaluator, type BrowserPage, type BrowserSession } from "@pe/browser";
import { documentActTargetSchema, sameOpenFence } from "@pe/agent-contracts";
import type { RevitPaneSelector } from "@pe/agent-contracts/browser";
import { peRoutes } from "@pe/mcps/product-catalog";
import {
  HOST_RUNTIME_SERVICE_HEADER,
  runtimeOwnerRejection,
} from "@pe/host-contracts/service-identity";
import type { BridgeSessionView } from "@pe/host-internal/bridge";
import { z } from "zod";
import { hostOwnership } from "./host-ownership.ts";

type Frame = { id: string; loaderId: string; url: string };
const pointSchema = z.object({ x: z.number(), y: z.number() });
type Point = z.infer<typeof pointSchema>;

const nativeView = peRoutes["page.native-view.read"];
const sameFrame = (a: Frame, b: Frame) =>
  a.id === b.id && a.loaderId === b.loaderId && a.url === b.url;
export class RevitPaneRefused extends Error {}
const lost = () =>
  new RevitPaneRefused("The PE Tools pane or its model opening changed. Open the pane again.");

function currentOpening(sessions: readonly BridgeSessionView[], selector: RevitPaneSelector) {
  const { session: id, processIncarnation: process } = selector.sdkSession;
  const matches = sessions.filter((session) => session.connected && session.sdkSessionId === id);
  const [session] = matches;
  if (
    matches.length !== 1 ||
    !session?.sessionId ||
    session.processId !== process.pid ||
    session.processStartUtcUnixMs !== process.startedAt ||
    runtimeOwnerRejection(hostOwnership, session)
  )
    throw new RevitPaneRefused(
      "The controlled Revit process has no matching Pe.App connection to this host.",
    );
  const documents = session.state?.openDocuments.filter((doc) => doc.key === selector.documentKey);
  const [row] = documents ?? [];
  const opening = documentActTargetSchema.safeParse({ key: row?.key, fence: row?.fence }).data;
  if (documents?.length !== 1 || !opening || !row?.isActive || row.window === "headless")
    throw new RevitPaneRefused(
      "The requested model has no active, windowed opening in this Revit session.",
    );
  return { session: session.sessionId, opening };
}

function trustedOrigin(raw: string, origins: readonly string[]) {
  const url = URL.parse(raw);
  return url && !url.username && !url.password && origins.includes(url.origin) ? url.origin : null;
}

function pageFrame(raw: string, origin: string, documentKey: string) {
  const url = URL.parse(raw);
  return (
    trustedOrigin(raw, [origin]) !== null &&
    !!url &&
    /^\/pages\/[^/]+\/$/.test(url.pathname) &&
    url.searchParams.getAll("target").length === 1 &&
    url.searchParams.get("target") === documentKey
  );
}

async function world(page: BrowserPage, frame: Frame) {
  const { executionContextId } = await page.send("Page.createIsolatedWorld", {
    frameId: frame.id,
    worldName: "Pea Revit pane",
  });
  return {
    contextId: executionContextId,
    evaluate: evaluator(page.sendRaw, executionContextId),
  };
}

async function registeredPane(page: BrowserPage, top: Frame, session: string) {
  const { contextId } = await world(page, top);
  const { result, exceptionDetails } = await page.send("Runtime.evaluate", {
    contextId,
    expression: `(async () => {
      if (location.href.split("#")[0] !== ${JSON.stringify(top.url)}) return null;
      const res = await fetch(${JSON.stringify(nativeView.path)}, {
        headers: ${JSON.stringify({ [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName })},
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3000),
      });
      return res.ok ? await res.json() : null;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) return undefined;
  const view = nativeView.output.safeParse(result.value).data;
  return view?.surface === "revit-pane" && view.session === session
    ? view.registrationId
    : undefined;
}

/** Read the actual frame element in the outer document to map trusted clicks into the pane. */
async function framePoint(page: BrowserPage, top: Frame, frameId: string, point?: Point) {
  const { contextId } = await world(page, top);
  const owner = await page.send("DOM.getFrameOwner", { frameId }).catch(() => null);
  if (!owner) return null;
  const { object } = await page.send("DOM.resolveNode", {
    backendNodeId: owner.backendNodeId,
    executionContextId: contextId,
  });
  if (!object.objectId) return null;
  try {
    const answer = await page.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: `function (point) {
        if (!(this instanceof HTMLIFrameElement) || this.ownerDocument !== document || !this.isConnected ||
            this.closest("[hidden], [inert]") || !this.checkVisibility({
              checkOpacity: true, checkVisibilityCSS: true,
            })) return null;
        const rect = this.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        if (!point) return { x: rect.x, y: rect.y };
        const x = rect.left + this.clientLeft + point.x;
        const y = rect.top + this.clientTop + point.y;
        return document.elementFromPoint(x, y) === this ? { x, y } : null;
      }`,
      arguments: [{ value: point ?? null }],
      returnByValue: true,
    });
    return pointSchema.safeParse(answer.result.value).data ?? null;
  } finally {
    await page.send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => undefined);
  }
}

type Attach = typeof attachBrowser;

export async function openRevitPane(
  selector: RevitPaneSelector,
  origins: readonly string[],
  home: string,
  sessions: () => Promise<readonly BridgeSessionView[]>,
  listSdk: NonNullable<Parameters<Attach>[1]>["list"],
  checkpoint: () => void,
  attach: Attach = attachBrowser,
) {
  const basis = currentOpening(await sessions(), selector);
  checkpoint();
  const browser = await attach(
    { revitSession: selector.sdkSession.session, home, privateControl: true },
    { process: selector.sdkSession.processIncarnation, list: listSdk },
  );
  let selected:
    | { page: BrowserPage; content: BrowserPage; top: Frame; frame: Frame; registrationId: string }
    | undefined;
  try {
    const targets = await browser.targets();
    for (const target of targets) {
      if (target.type !== "page" || !trustedOrigin(target.url, origins)) continue;
      checkpoint();
      const page = await browser.page({ targetId: target.id });
      let keep = false;
      try {
        const { frameTree } = await page.send("Page.getFrameTree");
        const top = frameTree.frame;
        const origin = trustedOrigin(top.url, origins);
        if (!origin) continue;
        const registrationId = await registeredPane(page, top, basis.session);
        if (!registrationId) continue;
        // Chromium can move a sandboxed Page into a separate renderer. Its frame token is then
        // advertised as an iframe target, and DOM.getFrameOwner still proves which pane holds it.
        const candidates = new Map(
          (frameTree.childFrames ?? []).map(
            ({ frame }) => [frame.id, { url: frame.url, frame }] as const,
          ),
        );
        const frames = new Map<string, { url: string; frame?: Frame }>(candidates);
        for (const target of targets)
          if (target.type === "iframe") frames.set(target.id, { url: target.url });
        const visible = [];
        for (const [id, candidate] of frames) {
          if (
            pageFrame(candidate.url, origin, selector.documentKey) &&
            (await framePoint(page, top, id))
          )
            visible.push({ id, ...candidate });
        }
        if (!visible.length) continue;
        const [match] = visible;
        if (selected || visible.length !== 1 || !match)
          throw new RevitPaneRefused(
            "More than one PE Tools Page matches the requested open model.",
          );
        const content = match.frame ? page : await browser.page({ targetId: match.id });
        try {
          const frame = match.frame ?? (await content.send("Page.getFrameTree")).frameTree.frame;
          if (frame.id !== match.id || !pageFrame(frame.url, origin, selector.documentKey))
            throw lost();
          selected = { page, content, top, frame, registrationId };
          keep = true;
        } finally {
          if (!keep && content !== page) await content.release();
        }
      } finally {
        if (!keep) await page.release();
      }
    }
    if (!selected)
      throw new RevitPaneRefused(
        "Show the model's bound Page in the registered PE Tools pane first.",
      );
    const { page, content, top, frame, registrationId } = selected;
    async function check() {
      checkpoint();
      const current = currentOpening(await sessions(), selector);
      if (
        current.session !== basis.session ||
        !sameOpenFence(current.opening.fence, basis.opening.fence)
      )
        throw lost();
      const { frameTree } = await page.send("Page.getFrameTree");
      const sameContent =
        content === page
          ? frameTree.childFrames?.some((child) => sameFrame(frame, child.frame))
          : sameFrame(frame, (await content.send("Page.getFrameTree")).frameTree.frame);
      if (!sameFrame(top, frameTree.frame) || !sameContent) throw lost();
      if ((await registeredPane(page, top, basis.session)) !== registrationId) throw lost();
      checkpoint();
    }
    await check();
    checkpoint();
    return {
      page,
      content,
      opening: basis.opening,
      actor: browser.info.id,
      url: frame.url,
      async read() {
        await check();
        if (!(await framePoint(page, top, frame.id))) throw lost();
        const context = await world(content, frame);
        await check();
        return context;
      },
      async pointer(local: Point) {
        const pointer = await framePoint(page, top, frame.id, local);
        await check();
        if (!pointer) throw lost();
        return pointer;
      },
      close: () => release(browser, selected),
    };
  } catch (error) {
    await release(browser, selected);
    throw error;
  }
}

async function release(
  browser: BrowserSession,
  selected?: { page: BrowserPage; content: BrowserPage },
) {
  try {
    if (selected && selected.page !== selected.content) await selected.content.release();
  } finally {
    try {
      await selected?.page.release();
    } finally {
      // Attached custody closes the browser client and keeper. Pe.App owns the WebView2 page.
      await browser.close();
    }
  }
}
