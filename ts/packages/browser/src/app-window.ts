import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import type { CdpClient, CommandOptions } from "./cdp.ts";
import { BrowserError } from "./errors.ts";

const pwaMethods = [
  "getOsAppState",
  "install",
  "changeAppUserSettings",
  "launch",
  "uninstall",
] as const;
type PwaMethod = (typeof pwaMethods)[number];
const launchedApp = z.object({ targetId: z.string().min(1) });

export const overlayFeature = "DesktopPWAsWindowControlsOverlayWithNoToggle";

async function pwa(
  cdp: CdpClient,
  command: PwaMethod,
  params: Record<string, unknown>,
  options?: CommandOptions,
): Promise<unknown> {
  const method = `PWA.${command}`;
  try {
    return await cdp.sendRaw(method, params, options);
  } catch (error) {
    if (error instanceof BrowserError && error.protocolCode === -32601)
      throw new BrowserError("PwaDomainUnavailable", `Chrome does not expose ${method}`, {
        method,
        protocolCode: error.protocolCode,
        outcome: "rejected",
        cause: error,
      });
    throw error;
  }
}

async function readManifestId(
  cdp: CdpClient,
  targetId: string,
  url: string,
  signal: AbortSignal,
): Promise<string> {
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const options = { sessionId, signal };
  const parsedLoaders = new Set<string>();
  const unsubscribe = cdp.subscribe((event) => {
    const { method, params } = event;
    if (
      event.sessionId === sessionId &&
      method === "Page.lifecycleEvent" &&
      params.name === "DOMContentLoaded" &&
      typeof params.loaderId === "string"
    )
      parsedLoaders.add(params.loaderId);
  });
  try {
    await cdp.sendRaw("Page.enable", {}, options);
    await cdp.sendRaw("Page.setLifecycleEventsEnabled", { enabled: true }, options);
    const navigation = z
      .object({ loaderId: z.string().optional(), errorText: z.string().optional() })
      .parse(await cdp.sendRaw("Page.navigate", { url }, options));
    if (navigation.errorText || !navigation.loaderId)
      throw new BrowserError("AppNavigationFailed", "Chrome could not load the app URL", {
        data: navigation,
      });
    while (!parsedLoaders.has(navigation.loaderId)) {
      try {
        await pause(25, undefined, { signal });
      } catch (cause) {
        throw new BrowserError("AppNavigationFailed", "Timed out waiting for the app document", {
          cause,
        });
      }
    }
    const manifest = z
      .object({
        url: z.string(),
        errors: z.array(z.object({ critical: z.boolean(), message: z.string() })),
        manifest: z.object({ id: z.string().optional() }).optional(),
      })
      .parse(await cdp.sendRaw("Page.getAppManifest", {}, options));
    const id = manifest.manifest?.id;
    if (!manifest.url || !id || manifest.errors.some((error) => error.critical))
      throw new BrowserError(
        "AppManifestUnavailable",
        "Chrome did not resolve the app manifest id",
        {
          data: manifest.errors,
        },
      );
    return id;
  } finally {
    unsubscribe();
    await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

function isAppAbsent(error: unknown, manifestId: string): boolean {
  // Chrome uses InvalidParams for both missing apps and malformed ids. Only absence is safe here.
  return (
    error instanceof BrowserError &&
    error.protocolCode === -32602 &&
    error.message === `Unknown web-app manifest id ${manifestId}`
  );
}

export async function uninstallApp(cdp: CdpClient, manifestId: string): Promise<void> {
  const uninstall = () => pwa(cdp, "uninstall", { manifestId }, { timeoutMs: 5000 });
  try {
    await uninstall();
  } catch (error) {
    // Retry only when Chrome confirms the app is still installed.
    const installed = await pwa(cdp, "getOsAppState", { manifestId }, { timeoutMs: 2000 }).then(
      () => true,
      (readError) => {
        if (isAppAbsent(readError, manifestId)) return false;
        throw error;
      },
    );
    if (installed) await uninstall();
  }
}

export async function launchApp(
  cdp: CdpClient,
  sourceTargetId: string,
  url: string,
  signal: AbortSignal,
  claimInstall: (manifestId: string) => Promise<void>,
): Promise<string> {
  const manifestId = await readManifestId(cdp, sourceTargetId, url, signal);
  const app = { manifestId };
  const exists = await pwa(cdp, "getOsAppState", app, { signal }).then(
    () => true,
    (error) => {
      if (isAppAbsent(error, manifestId)) return false;
      throw error;
    },
  );
  if (exists)
    throw new BrowserError("AppAlreadyInstalled", "This profile already contains the app", {
      data: app,
      outcome: "not-sent",
    });
  // Claim cleanup before dispatch because Chrome may install even if its reply is lost.
  await claimInstall(manifestId);
  await pwa(cdp, "install", { ...app, installUrlOrBundleUrl: url }, { signal });
  await pwa(cdp, "changeAppUserSettings", { ...app, displayMode: "standalone" }, { signal });
  const { targetId } = launchedApp.parse(await pwa(cdp, "launch", { ...app, url }, { signal }));
  const launched = await cdp.send("Target.getTargetInfo", { targetId });
  if (launched.targetInfo.type === "page") return targetId;
  // Newer Chrome returns a tab target. Match its native window to the driveable page target.
  const { windowId } = await cdp.send("Browser.getWindowForTarget", { targetId });
  const { targetInfos } = await cdp.send("Target.getTargets");
  for (const target of targetInfos) {
    if (target.type !== "page" || target.subtype === "prerender") continue;
    const window = await cdp.send("Browser.getWindowForTarget", { targetId: target.targetId });
    if (window.windowId === windowId) return target.targetId;
  }
  throw new BrowserError("AppTargetUnavailable", "Chrome did not expose the app window's page");
}
