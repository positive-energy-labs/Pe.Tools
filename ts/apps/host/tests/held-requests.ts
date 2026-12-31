import type { BrowserPage } from "@pe/browser";
import { expect } from "vite-plus/test";

export async function holdRequests(page: BrowserPage, urlPattern: string, bodyIncludes?: string) {
  const paused: string[] = [];
  let holding = true;
  const go = (requestId: string) => page.send("Fetch.continueRequest", { requestId });
  const stop = page.subscribe(({ method, params }) => {
    if (method !== "Fetch.requestPaused") return;
    const { requestId, request } = params as { requestId: string; request: { postData?: string } };
    if (holding && (!bodyIncludes || request.postData?.includes(bodyIncludes)))
      paused.push(requestId);
    else void go(requestId).catch(() => undefined);
  });
  await page.send("Fetch.enable", { patterns: [{ urlPattern }] });
  const end = async (answer: (requestId: string) => Promise<unknown>) => {
    holding = false;
    for (const requestId of paused.splice(0)) await answer(requestId).catch(() => undefined);
  };
  return {
    asked: () => expect.poll(() => paused.length).toBeGreaterThan(0),
    release: () => end(go),
    fail: () =>
      end((requestId) => page.send("Fetch.fulfillRequest", { requestId, responseCode: 503 })),
    async stop() {
      await end(go);
      stop();
      await page.send("Fetch.disable");
    },
  };
}
