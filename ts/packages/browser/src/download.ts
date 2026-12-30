import { constants } from "node:fs";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join, parse, resolve } from "node:path";
import type { Protocol } from "devtools-protocol";
import type { CdpClient, CdpEvent } from "./cdp.ts";
import { BrowserError } from "./errors.ts";
import type { GestureResult } from "./gestures.ts";

export interface DownloadResult {
  path: string;
  filename: string;
  bytes: number;
  url: string;
  guid: string;
}

export interface DownloadOptions {
  downloadDir: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const claimedGuids = new Set<string>();

function sanitizeFilename(raw: string, fallbackGuid: string): string {
  const noCtrl = Array.from(raw.trim(), (ch) => (ch.charCodeAt(0) < 32 ? "_" : ch)).join("");
  const cleaned = basename(noCtrl.replace(/[<>:"/\\|?*]/g, "_"));
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallbackGuid;
}

async function moveInto(downloadDir: string, saved: string, filename: string): Promise<string> {
  if (dirname(resolve(saved)) === downloadDir) return saved;
  const { name, ext } = parse(filename);
  for (let index = 0; ; index++) {
    const path = join(downloadDir, index === 0 ? filename : `${name} (${index})${ext}`);
    try {
      await copyFile(saved, path, constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") continue;
      throw error;
    }
    await rm(saved, { maxRetries: 10, retryDelay: 50 });
    return path;
  }
}

interface PausedFetch {
  requestId: string;
  frameId: string | undefined;
  responseStatusCode: number;
  requestUrl: string;
  responseHeaders: Array<{ name: string; value: string }>;
}

function readPausedFetch(params: Record<string, unknown>): PausedFetch | null {
  if (typeof params.requestId !== "string") return null;
  const request =
    typeof params.request === "object" && params.request !== null ? params.request : null;
  const requestUrl =
    request && "url" in request && typeof request.url === "string" ? request.url : "";
  const responseHeaders: Array<{ name: string; value: string }> = [];
  if (Array.isArray(params.responseHeaders)) {
    for (const entry of params.responseHeaders) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        "name" in entry &&
        "value" in entry &&
        typeof entry.name === "string" &&
        typeof entry.value === "string"
      ) {
        responseHeaders.push({ name: entry.name, value: entry.value });
      }
    }
  }
  return {
    requestId: params.requestId,
    frameId: typeof params.frameId === "string" ? params.frameId : undefined,
    responseStatusCode:
      typeof params.responseStatusCode === "number" ? params.responseStatusCode : 0,
    requestUrl,
    responseHeaders,
  };
}

export async function saveAddress(
  page: {
    send(method: string, params?: Record<string, unknown>): Promise<unknown>;
    subscribe(listener: (event: CdpEvent) => void): () => void;
  },
  url: string,
): Promise<void> {
  const { frameTree } = (await page.send(
    "Page.getFrameTree",
  )) as Protocol.Page.GetFrameTreeResponse;
  let answered!: () => void;
  const answer = new Promise<void>((done) => {
    answered = done;
  });
  let judged = false;
  let refused: { status: number; url: string } | undefined;
  const unsubscribe = page.subscribe((event) => {
    if (event.method !== "Fetch.requestPaused") return;
    const paused = readPausedFetch(event.params);
    if (!paused) return;
    const status = paused.responseStatusCode;
    const header = (name: string) =>
      paused.responseHeaders.find((one) => one.name.toLowerCase() === name)?.value ?? "";
    const asked = header("content-disposition");
    const file =
      /^\s*attachment/i.test(asked) ||
      !/^(text\/html|application\/xhtml\+xml)\b/i.test(header("content-type"));
    const final =
      !judged &&
      paused.frameId === frameTree.frame.id &&
      status >= 200 &&
      !(status >= 300 && status < 400);
    const save = final && status < 300 && file;
    if (final && !save) refused = { status, url: paused.requestUrl };
    judged ||= final;
    void page
      .send(
        save ? "Fetch.continueResponse" : "Fetch.continueRequest",
        save
          ? {
              requestId: paused.requestId,
              responseCode: status,
              responseHeaders: [
                ...paused.responseHeaders.filter(
                  (one) => one.name.toLowerCase() !== "content-disposition",
                ),
                {
                  name: "content-disposition",
                  value: asked.replace(/^\s*inline/i, "attachment") || "attachment",
                },
              ],
            }
          : { requestId: paused.requestId },
      )
      .catch(() => undefined);
    if (final) answered();
  });
  let failed: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await page.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }],
    });
    const went = (await page.send("Page.navigate", { url })) as Protocol.Page.NavigateResponse;
    if (!judged && !went.loaderId && !went.errorText) {
      await page.send("Page.reload", { ignoreCache: true });
      await Promise.race([answer, new Promise((done) => (timer = setTimeout(done, 15_000)))]);
    }
    if (!judged && went.errorText !== "net::ERR_ABORTED") failed = went.errorText ?? "no answer";
  } finally {
    clearTimeout(timer);
    unsubscribe();
    await page.send("Fetch.disable").catch(() => undefined);
  }
  if (failed)
    throw new BrowserError(
      "NavigationFailed",
      `${url} could not be requested (${failed}). Check the address, or open the page that links to it and download with --click-ref.`,
      { outcome: "rejected" },
    );
  if (refused)
    throw new BrowserError(
      "NotAFile",
      refused.status >= 400
        ? `${refused.url} answered ${refused.status}, so there is no file to save. On 401 or 403 this browser is not signed in to that site: use the person's own browser or the saved one and let them sign in there.`
        : `${refused.url} is a page, not a file. If it is a sign-in page, this browser's session there has ended: let the person sign in in its window, then download again. Otherwise read it with text.`,
      { outcome: "rejected", data: refused },
    );
}

const frameIdsIn = ({ frame, childFrames = [] }: Protocol.Page.FrameTree): string[] => [
  frame.id,
  ...childFrames.flatMap(frameIdsIn),
];

export async function captureDownload(
  browser: Pick<CdpClient, "send" | "sendRaw" | "subscribe">,
  targetId: string,
  options: DownloadOptions,
  trigger?: () => Promise<GestureResult | void>,
): Promise<DownloadResult> {
  const downloadDir = resolve(options.downloadDir);
  const timeoutMs = options.timeoutMs ?? 60_000;
  await mkdir(downloadDir, { recursive: true });

  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  let claimed: { guid: string; filename: string; url: string } | undefined;
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  try {
    await browser.sendRaw("Page.enable", {}, { sessionId });
    const { frameTree } = (await browser.sendRaw(
      "Page.getFrameTree",
      {},
      { sessionId },
    )) as Protocol.Page.GetFrameTreeResponse;
    const frames = new Set(frameIdsIn(frameTree));
    await browser.send("Target.setDiscoverTargets", { discover: true });
    // FOOTGUN: This setting is browser-wide. Any behavior but "default" also diverts and renames the person's own downloads.
    await browser.send("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true });

    const saved = await new Promise<string>((completed, failed) => {
      onAbort = () =>
        failed(
          new BrowserError("Aborted", "Download wait cancelled", {
            outcome: "unknown",
            cause: options.signal?.reason,
          }),
        );
      timer = setTimeout(
        () =>
          failed(
            new BrowserError(
              "Timeout",
              claimed
                ? `${claimed.filename} did not finish within ${timeoutMs}ms. It carries on in the browser and lands in the browser's own download folder. If the browser is asking where to save it or whether to keep it, answer there.`
                : `No download started from this tab within ${timeoutMs}ms. If the click opened the file in a tab instead, save that tab's address with download --url.`,
              { outcome: "unknown", data: claimed },
            ),
          ),
        timeoutMs,
      );
      unsubscribe = browser.subscribe((event: CdpEvent) => {
        const params = event.params as Record<string, string>;
        if (event.method === "Page.frameAttached" && event.sessionId === sessionId) {
          if (frames.has(params.parentFrameId!)) frames.add(params.frameId!);
        } else if (event.method === "Target.targetCreated") {
          const opened = event.params.targetInfo as Protocol.Target.TargetInfo;
          if (frames.has(opened.openerId ?? "")) frames.add(opened.targetId);
        } else if (event.method === "Browser.downloadWillBegin") {
          const { guid, frameId, suggestedFilename, url } = params;
          if (claimed || claimedGuids.has(guid!) || !frames.has(frameId!)) return;
          claimedGuids.add(guid!);
          claimed = {
            guid: guid!,
            filename: sanitizeFilename(suggestedFilename!, guid!),
            url: url!,
          };
        } else if (event.method === "Browser.downloadProgress" && params.guid === claimed?.guid) {
          if (params.state === "completed") completed(params.filePath ?? "");
          if (params.state === "canceled")
            failed(
              new BrowserError("DownloadCanceled", `Download canceled: ${claimed!.filename}`, {
                outcome: "rejected",
                data: claimed,
              }),
            );
        }
      });
      if (options.signal?.aborted) return onAbort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const judge = (click: GestureResult | void) => {
        if (!click || click.outcome === "done") return;
        const reason = "reason" in click ? ` (${click.reason})` : "";
        const hit = "hit" in click ? `, hit ${click.hit}` : "";
        throw new BrowserError("GestureBlocked", `Download click ${click.outcome}${reason}${hit}`, {
          outcome: click.outcome === "misplaced" ? "unknown" : "not-sent",
          data: click,
        });
      };
      trigger?.().then(judge).catch(failed);
    });
    const { guid, filename, url } = claimed!;
    const path = await moveInto(downloadDir, saved, filename).catch((cause) => {
      throw new BrowserError(
        "DownloadFailed",
        `${filename} finished downloading to ${saved || "an unreported path"} but could not be moved to ${downloadDir}`,
        { outcome: "unknown", cause, data: claimed },
      );
    });
    return { path, filename: basename(path), bytes: (await stat(path)).size, url, guid };
  } finally {
    clearTimeout(timer);
    unsubscribe();
    options.signal?.removeEventListener("abort", onAbort);
    if (claimed) claimedGuids.delete(claimed.guid);
    await browser.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
  }
}
