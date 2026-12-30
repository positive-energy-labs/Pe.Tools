import { gestures, openBrowser } from "@pe/browser";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { webClient } from "../../../scripts/web-paths.ts";
import { settle } from "./effect-test.ts";
import { expect, test } from "vite-plus/test";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { bootHost, DOC_FENCE, DOC_KEY, SESSION_ID, jsonReply } from "./action-host.ts";

const LEAF = "revit.apply.command.execute";

declare global {
  interface Window {
    sent: Array<{ kind?: string; action?: string; args?: { commandId?: string } }>;
  }
}

test("Chromium: Find posts Save through /pe/pages/launch in a browser, the Revit pane and the Tray panel, and Revit's own Find page keeps its native door", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  const posted: Array<{ commandId: unknown; target: unknown }> = [];
  const doors: string[] = [];
  const host = await bootHost({
    webRoot: webClient,
    onRequest: (req) => {
      const { pathname } = new URL(req.url ?? "/", "http://host");
      if (req.method === "POST" && ["/pe/pages/launch", "/actions"].includes(pathname))
        doors.push(pathname);
      return false;
    },
    exchange: (_session, request) => {
      const { requestId = randomUUID(), key, body, target } = JSON.parse(request.body || "{}");
      const ok = (result: unknown) =>
        jsonReply({ requestId, key, verdict: "ok", ranOn: target, result });
      if (key === "host.ops.catalog")
        return ok({
          hostContractVersion: HOST_CONTRACT_VERSION,
          keys: ["host.ops.catalog", "revit.read.commands.list", LEAF],
        });
      if (key === "revit.read.commands.list")
        return ok({
          rows: [
            {
              id: "ID_REVIT_FILE_SAVE",
              title: "Save",
              path: "File > Save",
              shortcut: "Ctrl+S",
              canPost: true,
              iconPngBase64: null,
            },
          ],
          page: { totalCount: 1, returnedCount: 1, isTruncated: false },
        });
      if (key === LEAF) {
        posted.push({ commandId: body.commandId, target });
        return ok({ commandId: body.commandId });
      }
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    },
  });
  const browser = await openBrowser({ mode: "headless" });
  try {
    const open = async (path: string, view: "none" | "pane" | "tray" | "revit") => {
      const page = await browser.page();
      await page.send("Page.enable");
      await page.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${((kind: string, show: object) => {
          window.sent = [];
          if (kind === "none") return;
          const heard = new Set<(event: { data: unknown }) => void>();
          const say = (data: unknown) => heard.forEach((hear) => hear({ data }));
          const webview = {
            addEventListener: (_: string, hear: (event: { data: unknown }) => void) =>
              heard.add(hear),
            removeEventListener: (_: string, hear: (event: { data: unknown }) => void) =>
              heard.delete(hear),
            postMessage: (message: {
              kind?: string;
              id?: string;
              args?: { commandId?: string };
            }) => {
              window.sent.push(message);
              if (kind !== "revit") return;
              if (message.kind === "pe.find.ready") setTimeout(() => say(show));
              if (message.kind === "pe.find.ui")
                setTimeout(() =>
                  say({
                    kind: "pe.find.ui.result",
                    id: message.id,
                    ok: true,
                    verdict: "ok",
                    result: message.args,
                  }),
                );
            },
          };
          Object.defineProperty(window, "chrome", { value: { webview } });
        }).toString()})(${JSON.stringify(view)}, ${JSON.stringify({
          kind: "pe.find.show",
          seq: 1,
          docKey: DOC_KEY,
          session: SESSION_ID,
          fence: DOC_FENCE,
        })})`,
      });
      await page.send("Page.navigate", { url: `${host.baseUrl}${path}` });
      return page;
    };
    const pick = async (page: Awaited<ReturnType<typeof open>>, words: string, row: string) => {
      const input = gestures(page);
      await expect
        .poll(() => input.type('input[aria-label^="Find "]', words))
        .toMatchObject({ outcome: "done" });
      await expect.poll(() => page.evaluate(() => document.body.innerText)).toContain(row);
      expect(await input.press("Enter")).toMatchObject({ outcome: "done" });
    };
    const findOpen = (page: Awaited<ReturnType<typeof open>>) =>
      page.evaluate(() => !!document.querySelector("#pe-find"));

    let place = "";
    for (const view of ["none", "pane", "tray"] as const) {
      const path = {
        none: `/takeoffs?target=${DOC_KEY}`,
        pane: `/takeoffs?place=${place}&surface=revit-pane&session=${SESSION_ID}`,
        tray: `/settings?target=${DOC_KEY}&shell=tray`,
      }[view];
      posted.length = doors.length = 0;
      const page = await open(path, view);
      const input = gestures(page);
      await expect
        .poll(() => page.evaluate(() => document.body.innerText), { message: view })
        .toMatch(/^(?!.*Choose a document).*Hospital/s);
      place ||= await page.evaluate(() => new URL(location.href).searchParams.get("place") ?? "");
      await input.press("Control+Shift+K");
      await pick(page, "Save", "File > Save");
      await expect
        .poll(() => posted)
        .toEqual([{ commandId: "ID_REVIT_FILE_SAVE", target: { key: DOC_KEY, fence: DOC_FENCE } }]);
      expect(doors).toEqual(["/pe/pages/launch"]);
      await expect.poll(() => findOpen(page)).toBe(false);
      expect(
        await page.evaluate(() => window.sent.filter((m) => m.kind === "pe.find.ui")),
        view,
      ).toEqual([]);
      const [receipt] = await settle(host.journal.read({ document: DOC_KEY }));
      expect(receipt).toMatchObject({ key: LEAF, state: "succeeded", caller: { kind: "human" } });
    }

    posted.length = doors.length = 0;
    const page = await open("/find", "revit");
    await pick(page, "Save", "File > Save");
    await expect
      .poll(() => page.evaluate(() => window.sent.filter(({ action }) => action === "handoff")))
      .toMatchObject([
        { kind: "pe.find.ui", action: "handoff", args: { commandId: "ID_REVIT_FILE_SAVE" } },
      ]);
    expect({ doors, posted }).toEqual({ doors: [], posted: [] });
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);
