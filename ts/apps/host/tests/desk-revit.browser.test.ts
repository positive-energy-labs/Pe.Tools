import { openBrowser } from "@pe/browser";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import {
  fakeSdk,
  openRevit,
  sessionCensus,
  type SdkReply,
} from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { bootHost, jsonReply, makeSessionRef, SDK_SESSION_ID, SESSION_ID } from "./action-host.ts";

const { process: revit } = makeSessionRef();
const session = openRevit(
  {
    id: SDK_SESSION_ID,
    pid: revit.id,
    processStartUtc: new Date(revit.startUtcUnixMs).toISOString(),
  },
  [],
);
const census = sessionCensus([session]);
const working: Record<string, SdkReply> = {
  "session list": census,
  "doc list": { result: { state: "ok", documents: [] } },
  "doc list --recent": { result: { state: "ok", recents: [] } },
  doctor: { result: { partial: [], revitYears: ["2024"] } },
};

async function openPage(replies: Record<string, SdkReply>, path: string) {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  const sdk = fakeSdk(mkdtempSync(join(tmpdir(), "pe-desk-revit-")));
  sdk.say({ replies: { ...working, ...replies } });
  const path0 = process.env.PATH;
  process.env.PATH = sdk.path;
  onTestFinished(() => void (process.env.PATH = path0));
  const host = await bootHost({
    webRoot: webClient,
    exchange: () => jsonReply({ verdict: "failed", code: "Unavailable", detail: "stand-in" }, 409),
    revitState: () => ({ kind: "machine" }),
  });
  onTestFinished(() => host.close());
  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Page.navigate", { url: `${host.baseUrl}${path}` });
  return page;
}

test("Chromium: the Desk's Revit row has the restart and stop buttons, and Settings opens the Desk at that row", async () => {
  const page = await openPage({}, "/settings?desk=whole");
  const row = () =>
    page.evaluate(() => {
      const found = document.querySelector<HTMLElement>("[data-desk-revit]");
      return {
        id: found?.dataset.row ?? null,
        verbs: [...(found?.querySelectorAll("button") ?? [])].map((b) => b.ariaLabel),
      };
    });
  await expect.poll(row).toEqual({ id: SESSION_ID, verbs: ["restart", "stop"] });

  const url = await page.evaluate(() => location.origin);
  await page.send("Page.navigate", {
    url: `${url}/settings?section=revit&session=${SDK_SESSION_ID}`,
  });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const door = [...document.querySelectorAll("button")].find(
          (b) => b.ariaLabel === "Show the desk" || b.textContent === "Show the desk",
        );
        door?.click();
        return !!door;
      }),
    )
    .toBe(true);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.activeElement?.closest<HTMLElement>("[data-desk-revit]")?.dataset.row ?? null,
      ),
    )
    .toBe(SESSION_ID);
});
