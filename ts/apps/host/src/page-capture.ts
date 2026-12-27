import { openBrowser, type BrowserSession } from "@pe/browser";
import { pageAddress, pageKeyOf, pageSlugOf } from "@pe/host-contracts/agent";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import type { PictureCaptures } from "./captures-route.ts";
import { pageOpenUrl } from "./page-libraries.ts";

const BROWSER_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
];

const DEFAULT_CAPTURE_WIDTH = 960;
const MAX_CAPTURE_HEIGHT = 10_000;

export class PageCaptureUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageCaptureUnavailableError";
  }
}

export interface PageCaptureArtifact {
  readonly sha256: string;
  readonly capturePath: string;
  readonly captureUrl: string;
  readonly width: number;
  readonly height: number;
  readonly byteSize: number;
}

const contentTypeOf = (pathname: string): string => {
  if (pathname.endsWith(".css")) return "text/css; charset=utf-8";
  if (pathname.endsWith(".js") || pathname.endsWith(".mjs")) {
    return "text/javascript; charset=utf-8";
  }
  if (pathname.endsWith(".svg")) return "image/svg+xml";
  if (pathname.endsWith(".json")) return "application/json; charset=utf-8";
  return "text/html; charset=utf-8";
};

const bounded = async <T>(work: Promise<T>, ms: number, message: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

function findBrowserExecutable(): string {
  const found = BROWSER_CANDIDATES.find(existsSync);
  if (!found) {
    throw new PageCaptureUnavailableError(
      "Page capture requires an installed Microsoft Edge or Chrome browser.",
    );
  }
  return found;
}

async function settleAndScreenshot(
  page: Awaited<ReturnType<BrowserSession["page"]>>,
  width: number,
  extraSettleMs: number,
): Promise<{ readonly bytes: Buffer; readonly width: number; readonly height: number }> {
  await page.evaluate(async (settleMs: number) => {
    const pe = (
      globalThis as unknown as {
        pe?: { uiReady?: Promise<unknown>; kitReady?: Promise<unknown> };
      }
    ).pe;
    if (pe?.uiReady) await pe.uiReady.catch(() => undefined);
    if (pe?.kitReady) await pe.kitReady.catch(() => undefined);
    if (document.fonts?.ready) await document.fonts.ready.catch(() => undefined);
    if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    for (const animation of document.getAnimations()) {
      if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
      else animation.cancel();
    }
    return true;
  }, extraSettleMs);

  const metrics = (await page.send("Page.getLayoutMetrics")) as {
    readonly cssContentSize?: { readonly width: number; readonly height: number };
  };
  const measuredHeight = Math.ceil(metrics.cssContentSize?.height ?? 700);
  if (measuredHeight > MAX_CAPTURE_HEIGHT) {
    throw Error(`Page capture exceeds the ${MAX_CAPTURE_HEIGHT}px height limit`);
  }
  const height = Math.max(120, Math.min(MAX_CAPTURE_HEIGHT, measuredHeight));
  const captureWidth = Math.max(320, Math.ceil(width));
  const screenshot = (await page.sendRaw(
    "Page.captureScreenshot",
    {
      format: "png",
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: captureWidth, height, scale: 2 },
    },
    { timeoutMs: 15_000 },
  )) as { readonly data: string };
  return {
    bytes: Buffer.from(screenshot.data, "base64"),
    width: captureWidth,
    height,
  };
}

export async function captureScratchPageHtml(input: {
  readonly slug: string;
  readonly html: string;
  readonly origin: string;
  readonly library: (path: string) => string | null;
  readonly withPageKey: (html: string, page: string) => string;
  readonly captures: PictureCaptures;
  readonly width?: number;
}): Promise<PageCaptureArtifact> {
  const pageKey = pageKeyOf(input.slug);
  if (!pageKey) throw Error(`Invalid Page slug '${input.slug}'`);
  const executablePath = findBrowserExecutable();
  const deny = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    deny.once("error", reject);
    deny.listen(0, "127.0.0.1", () => {
      deny.removeListener("error", reject);
      resolve();
    });
  });
  const address = deny.address();
  if (!address || typeof address === "string") {
    deny.close();
    throw Error("Page capture proxy has no port");
  }
  let browser: BrowserSession | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    browser = await openBrowser({
      executablePath,
      mode: "headless",
      timeoutMs: 12_000,
      args: [
        `--proxy-server=http://127.0.0.1:${address.port}`,
        "--proxy-bypass-list=<-loopback>",
        "--disable-quic",
      ],
    });
    return await bounded(
      (async () => {
        const page = await browser!.page();
        const failures: string[] = [];
        const pending = new Set<Promise<void>>();
        const url = `${input.origin}/pages/${input.slug}/`;
        let loaded!: () => void;
        const load = new Promise<void>((resolve) => {
          loaded = resolve;
        });
        const intercept = async (event: Record<string, unknown>) => {
          const requestId = event.requestId as string;
          const request = event.request as { url: string; method: string };
          const blocked = async (why: string) => {
            if (
              ["Document", "Script", "Stylesheet", "Image", "Font", "Media"].includes(
                event.resourceType as string,
              )
            ) {
              failures.push(`${why}: ${request.url}`);
            }
            await page.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
          };
          const destination = new URL(request.url);
          if (destination.origin !== input.origin || request.method !== "GET") {
            return blocked("Preview blocked asset");
          }
          let body: string | null;
          try {
            body =
              request.url === url
                ? input.withPageKey(input.html, pageKey)
                : input.library(destination.pathname);
          } catch (error) {
            failures.push(`Page library ${destination.pathname}: ${(error as Error).message}`);
            await page.send("Fetch.failRequest", { requestId, errorReason: "Failed" });
            return;
          }
          if (body === null) {
            return blocked("Preview requires self-contained HTML or a public Page library");
          }
          await page.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: "content-type", value: contentTypeOf(destination.pathname) },
              { name: "cache-control", value: "no-store" },
            ],
            body: Buffer.from(body, "utf8").toString("base64"),
          });
        };
        unsubscribe = page.subscribe((event) => {
          if (event.method === "Page.loadEventFired") loaded();
          if (event.method === "Page.windowOpen") {
            failures.push(`Preview blocked document: ${String(event.params.url)}`);
          }
          if (event.method === "Runtime.exceptionThrown") {
            const detail = event.params.exceptionDetails as {
              text: string;
              exception?: { description?: string };
            };
            failures.push(detail.exception?.description ?? detail.text);
          }
          if (event.method === "Fetch.requestPaused") {
            const task = intercept(event.params).catch((error: Error) => {
              failures.push(`Page interception failed: ${error.message}`);
            });
            pending.add(task);
            void task.finally(() => pending.delete(task));
          }
        });
        const width = input.width ?? DEFAULT_CAPTURE_WIDTH;
        await page.send("Runtime.enable");
        await page.send("Page.enable");
        await page.send("Network.enable");
        await page.send("Network.setBypassServiceWorker", { bypass: true });
        await page.send("Emulation.setDeviceMetricsOverride", {
          width,
          height: 700,
          deviceScaleFactor: 2,
          mobile: false,
        });
        await page.send("Fetch.enable", {
          patterns: [{ urlPattern: "*", requestStage: "Request" }],
        });
        const navigation = (await page.send("Page.navigate", { url })) as { errorText?: string };
        if (navigation.errorText) throw Error(navigation.errorText);
        await load;
        await Promise.all([...pending]);
        const shot = await settleAndScreenshot(page, width, 0);
        await Promise.all([...pending]);
        if (failures.length > 0) throw Error(failures[0]!);
        const kept = await input.captures.adoptWithPath(shot.bytes);
        return {
          sha256: kept.sha,
          capturePath: kept.path,
          captureUrl: new URL(kept.url, input.origin).href,
          width: shot.width,
          height: shot.height,
          byteSize: kept.byteSize,
        };
      })(),
      20_000,
      "Page capture exceeded its 20 second deadline",
    );
  } finally {
    unsubscribe?.();
    await browser?.close().catch(() => undefined);
    deny.close();
  }
}

export async function captureLivePage(input: {
  readonly key: string;
  readonly documentKey?: string;
  readonly width?: number;
  readonly origin: string;
  readonly fetchOrigin?: string;
  readonly runtimeService?: string;
  readonly captures: PictureCaptures;
}): Promise<
  PageCaptureArtifact & {
    readonly ok: true;
    readonly key: string;
    readonly openUrl: string;
    readonly openPath: string;
  }
> {
  const slug = pageSlugOf(input.key);
  const rawOpenUrl = pageOpenUrl(input.key);
  if (!slug || !rawOpenUrl) throw Error(`Invalid Page key '${input.key}'`);
  const executablePath = findBrowserExecutable();
  const navigationUrl = new URL(rawOpenUrl, input.fetchOrigin ?? input.origin);
  const publicOpenUrl = new URL(rawOpenUrl, input.origin);
  if (input.documentKey) {
    navigationUrl.searchParams.set("target", input.documentKey);
    publicOpenUrl.searchParams.set("target", input.documentKey);
  }
  const openPath = `/pe${pageAddress(slug, input.documentKey ?? null)}`;
  let browser: BrowserSession | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    browser = await openBrowser({
      executablePath,
      mode: "headless",
      timeoutMs: 12_000,
    });
    return await bounded(
      (async () => {
        const page = await browser!.page();
        const failures: string[] = [];
        let loaded!: () => void;
        const load = new Promise<void>((resolve) => {
          loaded = resolve;
        });
        unsubscribe = page.subscribe((event) => {
          if (event.method === "Page.loadEventFired") loaded();
          if (event.method === "Runtime.exceptionThrown") {
            const detail = event.params.exceptionDetails as {
              text: string;
              exception?: { description?: string };
            };
            failures.push(detail.exception?.description ?? detail.text);
          }
        });
        const width = input.width ?? DEFAULT_CAPTURE_WIDTH;
        await page.send("Runtime.enable");
        await page.send("Page.enable");
        await page.send("Network.enable");
        if (input.runtimeService) {
          await page.send("Network.setExtraHTTPHeaders", {
            headers: { [HOST_RUNTIME_SERVICE_HEADER]: input.runtimeService },
          });
        }
        await page.send("Emulation.setDeviceMetricsOverride", {
          width,
          height: 700,
          deviceScaleFactor: 2,
          mobile: false,
        });
        const navigation = (await page.send("Page.navigate", { url: navigationUrl.href })) as {
          errorText?: string;
        };
        if (navigation.errorText) throw Error(navigation.errorText);
        await load;
        const shot = await settleAndScreenshot(page, width, 250);
        if (failures.length > 0) throw Error(failures[0]!);
        const kept = await input.captures.adoptWithPath(shot.bytes);
        return {
          ok: true as const,
          key: input.key,
          openUrl: publicOpenUrl.href,
          openPath,
          sha256: kept.sha,
          capturePath: kept.path,
          captureUrl: new URL(kept.url, input.origin).href,
          width: shot.width,
          height: shot.height,
          byteSize: kept.byteSize,
        };
      })(),
      25_000,
      "Live page capture exceeded its 25 second deadline",
    );
  } finally {
    unsubscribe?.();
    await browser?.close().catch(() => undefined);
  }
}
