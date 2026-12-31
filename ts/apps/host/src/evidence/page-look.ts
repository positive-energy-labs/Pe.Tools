import { BrowserError, findBrowserExecutable, openBrowser, type BrowserSession } from "@pe/browser";
import { pageAddress, pageKeyOf, pageSlugOf } from "@pe/host-contracts/agent";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { pageOpenUrl } from "../page-libraries.ts";

const MAX_HEIGHT = 10_000;
const FIRST_ANSWER_MS = 8_000;
export const PAGE_CAPTURE_HEADER = "x-pe-page-capture";
export const PAGE_CAPTURE_TOKEN = randomUUID();
const isLoopbackPageUrl = (raw: string) => {
  try {
    const u = new URL(raw);
    return (
      (u.hostname === "127.0.0.1" || u.hostname === "localhost") &&
      /^\/pages\/[^/]+(?:\/|$)/i.test(u.pathname)
    );
  } catch {
    return false;
  }
};
const BLOCKED = new Set(["Document", "Script", "Stylesheet", "Image", "Font", "Media"]);
const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};
const mimeOf = (p: string) =>
  MIME[Object.keys(MIME).find((ext) => p.endsWith(ext)) ?? ""] ?? "text/html; charset=utf-8";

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
export interface PageCaptureSink {
  readonly adoptWithPath: (bytes: Uint8Array) => Promise<{
    readonly sha: string;
    readonly path: string;
    readonly url: string;
    readonly byteSize: number;
  }>;
}

type BrowserPage = Awaited<ReturnType<BrowserSession["page"]>>;

async function pageText(ms: number, app: boolean) {
  const w = window as Window & { pe?: { uiReady?: Promise<unknown> } };
  if (w.pe?.uiReady) await w.pe.uiReady.catch(() => undefined);
  if (document.fonts?.ready) await document.fonts.ready.catch(() => undefined);
  if (!app && ms > 0) await new Promise((r) => setTimeout(r, ms));
  do {
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  } while (app && document.querySelector('[data-startup], [data-readiness="pending"]'));
  for (const a of document.getAnimations()) {
    if (Number.isFinite(a.effect?.getComputedTiming().endTime)) a.finish();
    else a.cancel();
  }
  return (document.body?.innerText ?? "").trim();
}

async function renderPagePng(opts: {
  url: string;
  width: number;
  height?: number;
  scale?: number;
  fullPage?: boolean;
  settleMs?: number;
  waitForApp?: boolean;
  firstAnswerMs?: number;
  timeoutMs?: number;
  home?: string;
  headers?: Record<string, string>;
  args?: readonly string[];
  setup?: (page: BrowserPage) => Promise<void>;
  onEvent?: (
    e: { method: string; params: Record<string, unknown> },
    page: BrowserPage,
    fail: (msg: string) => void,
    track: (p: Promise<void>) => void,
  ) => void;
}) {
  const executablePath = await findBrowserExecutable().catch((e: unknown) => {
    if (e instanceof BrowserError && e.code === "ExecutableNotFound")
      throw new PageCaptureUnavailableError(e.message);
    throw e;
  });
  let browser: BrowserSession | undefined;
  let unsub: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstAnswer: ReturnType<typeof setTimeout> | undefined;
  try {
    browser = await openBrowser({
      executablePath,
      mode: "headless",
      timeoutMs: 12_000,
      ...(opts.home && { home: opts.home }),
      ...(opts.args && { args: [...opts.args] }),
      viewport: { width: opts.width, height: opts.height ?? 700 },
    });
    const run = async () => {
      const page = await browser!.page(opts.home ? { create: true } : undefined);
      const failures: string[] = [];
      const pending = new Set<Promise<void>>();
      const load = Promise.withResolvers<void>();
      const track = (p: Promise<void>) => {
        pending.add(p);
        void p.finally(() => pending.delete(p));
      };
      unsub = page.subscribe((e) => {
        if (e.method === "Page.loadEventFired") load.resolve();
        if (e.method === "Runtime.exceptionThrown") {
          const d = e.params.exceptionDetails as {
            text: string;
            exception?: { description?: string };
          };
          failures.push(d.exception?.description ?? d.text);
        }
        opts.onEvent?.(e, page, (m) => failures.push(m), track);
      });
      const headers = isLoopbackPageUrl(opts.url)
        ? { ...opts.headers, [PAGE_CAPTURE_HEADER]: PAGE_CAPTURE_TOKEN }
        : opts.headers;
      await Promise.all([
        page.send("Runtime.enable"),
        page.send("Page.enable"),
        page.send("Network.enable"),
        ...(headers ? [page.send("Network.setExtraHTTPHeaders", { headers })] : []),
        page.send("Emulation.setDeviceMetricsOverride", {
          width: opts.width,
          height: opts.height ?? 700,
          deviceScaleFactor: opts.scale ?? 1,
          mobile: false,
        }),
      ]);
      await opts.setup?.(page);
      const nav = (await page.send("Page.navigate", { url: opts.url })) as { errorText?: string };
      if (nav.errorText) throw Error(nav.errorText);
      const firstAnswerLimit = opts.firstAnswerMs ?? FIRST_ANSWER_MS;
      const deadline =
        opts.waitForApp &&
        new Promise<null>((resolve) => {
          firstAnswer = setTimeout(() => resolve(null), firstAnswerLimit);
        });
      if (deadline) await Promise.race([load.promise, deadline]);
      const app =
        deadline &&
        (await page.evaluate(() => document.documentElement?.hasAttribute("data-pe-app") ?? false));
      const ready = load.promise.then(async () => {
        await Promise.all(pending);
        return page.evaluate(pageText, opts.settleMs ?? 0, Boolean(app));
      });
      const text = app && deadline ? await Promise.race([ready, deadline]) : await ready;
      clearTimeout(firstAnswer);
      if (text === null)
        throw new PageCaptureUnavailableError(
          `The page is still loading after ${firstAnswerLimit / 1000} seconds. Try look again when the page is ready.`,
        );
      await Promise.all(pending);
      if (failures.length) throw Error(failures[0]!);
      let [width, height] = [opts.width, opts.height ?? 600];
      let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
      if ((opts.scale ?? 1) > 1) {
        const m = (await page.send("Page.getLayoutMetrics")) as {
          cssContentSize?: { height: number };
        };
        const measured = Math.ceil(m.cssContentSize?.height ?? 700);
        if (measured > MAX_HEIGHT)
          throw Error(`Page capture exceeds the ${MAX_HEIGHT}px height limit`);
        [width, height] = [
          Math.max(320, Math.ceil(opts.width)),
          Math.max(120, Math.min(MAX_HEIGHT, measured)),
        ];
        clip = { x: 0, y: 0, width, height, scale: opts.scale! };
      }
      const { data } = (await page.sendRaw(
        "Page.captureScreenshot",
        {
          format: "png",
          ...(clip
            ? { captureBeyondViewport: true, clip }
            : opts.fullPage
              ? { captureBeyondViewport: true }
              : {}),
        },
        { timeoutMs: 15_000 },
      )) as { data: string };
      return { bytes: Buffer.from(data, "base64"), width, height, text };
    };
    return await (opts.timeoutMs
      ? Promise.race([
          run(),
          new Promise<never>(
            (_, rej) =>
              (timer = setTimeout(
                () =>
                  rej(Error(`Page capture exceeded its ${opts.timeoutMs! / 1000} second deadline`)),
                opts.timeoutMs,
              )),
          ),
        ])
      : run());
  } finally {
    clearTimeout(timer);
    clearTimeout(firstAnswer);
    unsub?.();
    await browser?.close().catch(() => undefined);
    if (opts.home) await rm(opts.home, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function keepShot(
  captures: PageCaptureSink,
  shot: { bytes: Buffer; width: number; height: number },
  origin: string,
): Promise<PageCaptureArtifact> {
  const k = await captures.adoptWithPath(shot.bytes);
  return {
    sha256: k.sha,
    capturePath: k.path,
    captureUrl: new URL(k.url, origin).href,
    width: shot.width,
    height: shot.height,
    byteSize: k.byteSize,
  };
}

export const capturePageUrl = (opts: {
  url: string;
  scratchRoot: string;
  width?: number;
  height?: number;
  fullPage?: boolean;
  firstAnswerMs?: number;
}) =>
  renderPagePng({
    ...opts,
    width: opts.width ?? 800,
    height: opts.height ?? 600,
    settleMs: 150,
    waitForApp: true,
    home: join(opts.scratchRoot, "look-browser", randomUUID()),
  });

export async function captureScratchPageHtml(input: {
  slug: string;
  html: string;
  origin: string;
  library: (path: string) => string | null;
  withPageKey: (html: string, page: string) => string;
  captures: PageCaptureSink;
  width?: number;
}): Promise<PageCaptureArtifact> {
  const pageKey = pageKeyOf(input.slug);
  if (!pageKey) throw Error(`Invalid Page slug '${input.slug}'`);
  const deny = createServer((s) => s.destroy());
  const port = await new Promise<number>((res, rej) =>
    deny.once("error", rej).listen(0, "127.0.0.1", () => {
      const a = deny.address();
      if (a && typeof a !== "string") res(a.port);
      else rej(Error("Page capture proxy has no port"));
    }),
  ).catch((e) => {
    deny.close();
    throw e;
  });
  const url = `${input.origin}/pages/${input.slug}/`;
  try {
    const shot = await renderPagePng({
      url,
      width: input.width ?? 960,
      scale: 2,
      timeoutMs: 20_000,
      args: [
        `--proxy-server=http://127.0.0.1:${port}`,
        "--proxy-bypass-list=<-loopback>",
        "--disable-quic",
      ],
      setup: async (page) => {
        await page.send("Network.setBypassServiceWorker", { bypass: true });
        await page.send("Fetch.enable", {
          patterns: [{ urlPattern: "*", requestStage: "Request" }],
        });
      },
      onEvent: (e, page, fail, track) => {
        if (e.method === "Page.windowOpen")
          fail(`Preview blocked document: ${String(e.params.url)}`);
        if (e.method !== "Fetch.requestPaused") return;
        track(
          (async () => {
            const requestId = e.params.requestId as string;
            const req = e.params.request as { url: string; method: string };
            const dest = new URL(req.url);
            const block = async (why: string) => {
              if (BLOCKED.has(e.params.resourceType as string)) fail(`${why}: ${req.url}`);
              await page.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
            };
            if (dest.origin !== input.origin || req.method !== "GET")
              return block("Preview blocked asset");
            let body: string | null;
            try {
              body =
                req.url === url
                  ? input.withPageKey(input.html, pageKey)
                  : input.library(dest.pathname);
            } catch (err) {
              fail(`Page library ${dest.pathname}: ${(err as Error).message}`);
              await page.send("Fetch.failRequest", { requestId, errorReason: "Failed" });
              return;
            }
            if (body === null)
              return block("Preview requires self-contained HTML or a public Page library");
            await page.send("Fetch.fulfillRequest", {
              requestId,
              responseCode: 200,
              responseHeaders: [
                { name: "content-type", value: mimeOf(dest.pathname) },
                { name: "cache-control", value: "no-store" },
              ],
              body: Buffer.from(body, "utf8").toString("base64"),
            });
          })().catch((err: Error) => fail(`Page interception failed: ${err.message}`)),
        );
      },
    });
    return await keepShot(input.captures, shot, input.origin);
  } finally {
    deny.close();
  }
}

export async function captureLivePage(input: {
  key: string;
  documentKey?: string;
  width?: number;
  origin: string;
  fetchOrigin?: string;
  runtimeService?: string;
  captures: PageCaptureSink;
}) {
  const [slug, rawOpenUrl] = [pageSlugOf(input.key), pageOpenUrl(input.key)];
  if (!slug || !rawOpenUrl) throw Error(`Invalid Page key '${input.key}'`);
  const [navUrl, publicUrl] = [
    new URL(rawOpenUrl, input.fetchOrigin ?? input.origin),
    new URL(rawOpenUrl, input.origin),
  ];
  if (input.documentKey) {
    navUrl.searchParams.set("target", input.documentKey);
    publicUrl.searchParams.set("target", input.documentKey);
  }
  const shot = await renderPagePng({
    url: navUrl.href,
    width: input.width ?? 960,
    scale: 2,
    settleMs: 250,
    timeoutMs: 25_000,
    ...(input.runtimeService && {
      headers: { [HOST_RUNTIME_SERVICE_HEADER]: input.runtimeService },
    }),
  });
  return {
    ok: true as const,
    key: input.key,
    openUrl: publicUrl.href,
    openPath: `/pe${pageAddress(slug, input.documentKey ?? null)}`,
    ...(await keepShot(input.captures, shot, input.origin)),
  };
}
