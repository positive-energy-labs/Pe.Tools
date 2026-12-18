import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import type { CdpClient, CdpEvent } from "./cdp.ts";
import { BrowserError } from "./errors.ts";

export interface DownloadResult {
  /** Absolute path to the completed downloaded file on disk. */
  path: string;
  /** Clean filename (derived from Chrome's suggestedFilename). */
  filename: string;
  /** Verified byte size on disk. */
  bytes: number;
  /** Source URL reported by Chrome. */
  url: string;
  /** CDP download guid. */
  guid: string;
}

export interface DownloadOptions {
  /** Directory to write the downloaded file into. */
  downloadDir: string;
  /** Maximum wait time for the download to finish (default 60_000 ms). */
  timeoutMs?: number;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
  /** Optional set of CDP frame IDs belonging to the triggering page for download correlation. */
  frameIds?: ReadonlySet<string>;
}

interface DownloadCoordinator {
  active: number;
  claimedGuids: Set<string>;
}

const coordinators = new WeakMap<object, DownloadCoordinator>();

function coordinatorFor(browser: object): DownloadCoordinator {
  let state = coordinators.get(browser);
  if (!state) {
    state = { active: 0, claimedGuids: new Set() };
    coordinators.set(browser, state);
  }
  return state;
}

function sanitizeFilename(raw: string, fallbackGuid: string): string {
  const noCtrl = Array.from(raw.trim(), (ch) => (ch.charCodeAt(0) < 32 ? "_" : ch)).join("");
  const cleaned = basename(noCtrl.replace(/[<>:"/\\|?*]/g, "_"));
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallbackGuid;
}

/**
 * Atomically reserve a unique destination filename using O_CREAT | O_EXCL (`wx`) so concurrent
 * same-name downloads can never overwrite each other.
 */
async function reserveUniqueDestination(dir: string, filename: string): Promise<string> {
  const ext = extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  for (let index = 0; index < 1000; index++) {
    const candidate = join(dir, index === 0 ? filename : `${stem} (${index})${ext}`);
    try {
      const handle = await open(candidate, "wx");
      await handle.close();
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") continue;
      throw error;
    }
  }
  const fallback = join(
    dir,
    `${stem}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`,
  );
  const handle = await open(fallback, "wx");
  await handle.close();
  return fallback;
}

async function waitForFileAndFinalize(
  reportedPath: string,
  downloadDir: string,
  safeName: string,
): Promise<{ path: string; bytes: number }> {
  // CDP explicitly notes that `downloadProgress(completed)` can fire before the OS directory entry
  // is flushed or released by Chromium/Windows Defender. Retry boundedly on ENOENT/EBUSY/EPERM.
  const deadline = Date.now() + 3_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const info = await stat(reportedPath);
      if (basename(reportedPath) === safeName) {
        return { path: reportedPath, bytes: info.size };
      }
      const finalPath = await reserveUniqueDestination(downloadDir, safeName);
      try {
        await rename(reportedPath, finalPath);
        const finalInfo = await stat(finalPath);
        return { path: finalPath, bytes: finalInfo.size };
      } catch (error) {
        await unlink(finalPath).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      lastError = error;
      if (code === "ENOENT" || code === "EBUSY" || code === "EPERM" || code === "EACCES") {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error(`Downloaded file did not appear at ${reportedPath}`);
}

/**
 * Enable CDP downloads into `downloadDir` and deterministically await one completed file.
 * Subscribes BEFORE invoking `trigger`, correlates by page frame ID + claimed GUID,
 * and restores the browser's default download behavior on exit.
 */
export async function captureDownload(
  browser: Pick<CdpClient, "send" | "subscribe">,
  options: DownloadOptions,
  trigger?: () => Promise<unknown>,
): Promise<DownloadResult> {
  const downloadDir = resolve(options.downloadDir);
  const timeoutMs = options.timeoutMs ?? 60_000;
  await mkdir(downloadDir, { recursive: true });

  const state = coordinatorFor(browser);
  state.active++;
  try {
    await browser.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: downloadDir,
      eventsEnabled: true,
    });
  } catch (error) {
    state.active = Math.max(0, state.active - 1);
    throw error;
  }

  let claimedGuid: string | undefined;
  let claimedMeta: { suggestedFilename: string; url: string } | undefined;
  let settled = false;

  try {
    return await new Promise<DownloadResult>((resolveDownload, rejectDownload) => {
      const cleanup = () => {
        clearTimeout(timer);
        unsubscribe();
        options.signal?.removeEventListener("abort", onAbort);
        if (claimedGuid) state.claimedGuids.delete(claimedGuid);
      };
      const fail = (error: BrowserError) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectDownload(error);
      };
      const succeed = (result: DownloadResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveDownload(result);
      };
      const onAbort = () =>
        fail(
          new BrowserError("Aborted", "Download wait cancelled", {
            outcome: "unknown",
            cause: options.signal?.reason,
          }),
        );
      const timer = setTimeout(
        () =>
          fail(
            new BrowserError("Timeout", `Download did not complete within ${timeoutMs}ms`, {
              outcome: "unknown",
            }),
          ),
        timeoutMs,
      );
      const unsubscribe = browser.subscribe((event: CdpEvent) => {
        if (event.method === "Browser.downloadWillBegin") {
          if (claimedGuid) return;
          const guid = typeof event.params.guid === "string" ? event.params.guid : "";
          if (!guid || state.claimedGuids.has(guid)) return;
          const frameId = typeof event.params.frameId === "string" ? event.params.frameId : "";
          if (
            options.frameIds &&
            options.frameIds.size > 0 &&
            frameId &&
            !options.frameIds.has(frameId)
          ) {
            return;
          }
          state.claimedGuids.add(guid);
          claimedGuid = guid;
          claimedMeta = {
            suggestedFilename:
              typeof event.params.suggestedFilename === "string"
                ? event.params.suggestedFilename
                : guid,
            url: typeof event.params.url === "string" ? event.params.url : "",
          };
          return;
        }
        if (event.method !== "Browser.downloadProgress") return;
        const guid = typeof event.params.guid === "string" ? event.params.guid : "";
        const stateName = typeof event.params.state === "string" ? event.params.state : "";
        if (!guid || guid !== claimedGuid || !claimedMeta) return;
        const meta = claimedMeta;
        if (stateName === "canceled") {
          fail(
            new BrowserError("DownloadCanceled", `Download canceled: ${meta.suggestedFilename}`, {
              outcome: "rejected",
              data: { guid, url: meta.url, filename: meta.suggestedFilename },
            }),
          );
          return;
        }
        if (stateName !== "completed") return;
        void (async () => {
          try {
            const reportedPath =
              typeof event.params.filePath === "string" && event.params.filePath
                ? event.params.filePath
                : join(downloadDir, guid);
            const safeName = sanitizeFilename(meta.suggestedFilename, guid);
            const finalized = await waitForFileAndFinalize(reportedPath, downloadDir, safeName);
            succeed({
              path: finalized.path,
              filename: basename(finalized.path),
              bytes: finalized.bytes,
              url: meta.url,
              guid,
            });
          } catch (cause) {
            fail(
              new BrowserError(
                "DownloadFailed",
                "Completed download could not be finalized on disk",
                {
                  outcome: "unknown",
                  cause,
                  data: { guid, filename: meta.suggestedFilename },
                },
              ),
            );
          }
        })();
      });

      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });

      if (trigger) {
        void trigger().catch((cause) => {
          fail(
            cause instanceof BrowserError
              ? cause
              : new BrowserError(
                  "DownloadFailed",
                  cause instanceof Error ? cause.message : String(cause),
                  { outcome: "unknown", cause },
                ),
          );
        });
      }
    });
  } finally {
    state.active = Math.max(0, state.active - 1);
    if (state.active === 0) {
      await browser
        .send("Browser.setDownloadBehavior", { behavior: "default" })
        .catch(() => undefined);
    }
  }
}
