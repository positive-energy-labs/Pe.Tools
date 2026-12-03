import { reveal } from "@pe/host-contracts/credential-read";
import { mkdir } from "node:fs/promises";
import { openBrowser, type BrowserPage, type OpenBrowserOptions } from "@pe/browser";
import { z } from "zod";
import type { BrowserProxy } from "./chat-browser-proxy.ts";

const authEvent = z.object({
  requestId: z.string(),
  authChallenge: z.object({ source: z.string().optional(), origin: z.string(), realm: z.string() }),
});
const pausedEvent = z.object({ requestId: z.string() });

export const proxyLaunchArgs = (origin: string) => [
  `--proxy-server=${origin}`,
  "--proxy-bypass-list=<-loopback>",
  "--disable-quic",
  "--disable-background-networking",
  "--dns-prefetch-disable",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-extensions",
];

async function authenticate(page: BrowserPage, proxy: BrowserProxy) {
  let answered = false;
  const unsubscribe = page.subscribe(({ method, params }) => {
    if (method === "Fetch.requestPaused") {
      const event = pausedEvent.safeParse(params);
      if (event.success) void page.send("Fetch.continueRequest", event.data).catch(() => {});
    } else if (method === "Fetch.authRequired") {
      const event = authEvent.safeParse(params);
      if (!event.success) return;
      const { requestId, authChallenge } = event.data;
      const trusted =
        !answered &&
        authChallenge.source === "Proxy" &&
        authChallenge.origin === proxy.origin &&
        authChallenge.realm === proxy.realm;
      if (trusted) answered = true;
      void page
        .send("Fetch.continueWithAuth", {
          requestId,
          authChallengeResponse: trusted
            ? { response: "ProvideCredentials", username: "pea", password: reveal(proxy.password) }
            : { response: "CancelAuth" },
        })
        .catch(() => {});
    }
  });
  try {
    await page.send("Fetch.enable", {
      patterns: [{ urlPattern: proxy.bootstrap }],
      handleAuthRequests: true,
    });
    const result = await page.send("Page.navigate", { url: proxy.bootstrap });
    if (result.errorText || !proxy.authenticated())
      throw Error("Browser proxy authentication failed.");
  } finally {
    unsubscribe();
    await page.send("Fetch.disable");
  }
}

export async function launchContentBrowser(
  proxy: BrowserProxy,
  options: Pick<OpenBrowserOptions, "mode" | "home" | "profile">,
  downloadPath: string,
) {
  const browser = await openBrowser({
    ...options,
    lifetime: "caller",
    privateControl: true,
    restrictedContent: true,
    args: proxyLaunchArgs(proxy.origin),
  });
  try {
    // Chrome writes downloads to a scratch directory dedicated to this browser launch.
    await mkdir(downloadPath, { recursive: true });
    await browser.sendRaw("Browser.setDownloadBehavior", { behavior: "allow", downloadPath });
    const blank = (await browser.targets()).find(
      ({ type, url }) => type === "page" && url === "about:blank",
    );
    if (!blank) throw Error("The browser did not have a clean startup tab.");
    const page = await browser.page({ targetId: blank.id });
    await authenticate(page, proxy);
    proxy.refusal();
    return { browser, page };
  } catch (cause) {
    await browser.close();
    throw cause;
  }
}
