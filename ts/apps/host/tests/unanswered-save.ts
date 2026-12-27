import type { BrowserPage } from "@pe/browser";
import { expect } from "vite-plus/test";

export const typeOverUnansweredSave = async (
  page: BrowserPage,
  steps: {
    save: () => Promise<unknown>;
    type: () => Promise<unknown>;
    redrawn: () => Promise<unknown>;
    saveAgain: () => Promise<unknown>;
  },
) => {
  const paused: string[] = [];
  const stop = page.subscribe(({ method, params }) => {
    if (method === "Fetch.requestPaused") paused.push((params as { requestId: string }).requestId);
  });
  await page.send("Fetch.enable", {
    patterns: (["Request", "Response"] as const).map((requestStage) => ({
      urlPattern: "*/pe/cells/edit*",
      requestStage,
    })),
  });
  await steps.save();
  await expect.poll(() => paused.length).toBe(1);
  await steps.type();
  await page.send("Fetch.continueRequest", { requestId: paused[0]! });
  await steps.redrawn();
  await expect.poll(() => paused.length).toBe(2);
  await steps.saveAgain();
  stop();
  await page.send("Fetch.disable");
};
