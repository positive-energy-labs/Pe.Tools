import { openBrowser } from "@pe/browser";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
import { bootHost, jsonReply, makeSessionRef, SDK_SESSION_ID } from "./action-host.ts";

const { process: revit } = makeSessionRef();
const TITLE = "Pe drive dialog";
const TEXT = "Nothing depends on this answer.";
const HWND = 9001;
const processStartUtc = new Date(revit.startUtcUnixMs).toISOString();
const waitingSession = openRevit({ id: SDK_SESSION_ID, pid: revit.id, processStartUtc }, [], {
  bridge: {
    phase: "dialog-waiting",
    modal: { class: "#32770", handle: HWND, title: TITLE },
  },
});
const replies: Record<string, SdkReply> = {
  "session list": sessionCensus([waitingSession]),
  "session dialogs": {
    result: {
      detail: null,
      expectSession: "/receipts/one.json",
      id: SDK_SESSION_ID,
      lifecycle: null,
      nativeRequestId: null,
      phase: "listed",
      pid: revit.id,
      processStartUtc,
      recentSessionEvent: null,
      requestId: null,
      sessionJournal: "/journal",
      state: "ok",
      target: null,
      windows: [
        {
          childTexts: [TEXT],
          handle: String(HWND),
          identity: null,
          modal: true,
          title: TITLE,
          windowClass: "#32770",
        },
      ],
    },
  },
  "doc list": { result: { state: "ok", documents: [] } },
  "doc list --recent": { result: { state: "ok", recents: [] } },
  doctor: { result: { partial: [], revitYears: ["2026"] } },
};

test("Chromium: Settings > Revit names the waiting dialog title and text and does not say ready", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  const sdk = fakeSdk(mkdtempSync(join(tmpdir(), "pe-dialog-waiting-web-")));
  sdk.say({ replies });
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
  await page.send("Page.navigate", { url: `${host.baseUrl}/settings?section=revit` });

  const sectionText = () =>
    page.evaluate(
      () => document.querySelector<HTMLElement>('section[aria-label^="Revit 20"]')?.innerText ?? "",
    );
  const statusText = () =>
    page.evaluate(() => document.querySelector<HTMLElement>('[role="status"]')?.innerText ?? "");

  await expect.poll(sectionText, { timeout: 30_000 }).toContain(`"${TITLE}": "${TEXT}"`);
  const rowText = await sectionText();
  expect(rowText).toContain("Answer it in Revit");
  expect(rowText).toContain("dialog");
  expect(rowText).not.toMatch(/\bready\b/);
  expect(await statusText()).toContain(`Revit 2026 waits on "${TITLE}": "${TEXT}"`);

  const shotPath = resolve(
    import.meta.dirname,
    "../../../../.artifacts/dialog-waiting-settings.png",
  );
  mkdirSync(dirname(shotPath), { recursive: true });
  const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
    data: string;
  };
  writeFileSync(shotPath, Buffer.from(data, "base64"));
}, 60_000);
