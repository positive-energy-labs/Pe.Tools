import { webClient as webRoot } from "../../../scripts/web-paths.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { HOST_RUNTIME_SERVICE_QUERY } from "@pe/host-contracts/contracts";
import { gestures, openBrowser } from "@pe/browser";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { createMockPluginServer, loadBundledPlugin } from "./plugin-harness.ts";

const T3_STAND_IN = `<!doctype html><meta charset="utf-8"><title>T3 stand-in</title><script>
  window.heard = [];
  addEventListener("message", (event) => {
    if (event.origin === location.origin) heard.push(event.data);
  });
  window.say = (message) => parent.postMessage(message, location.origin);
  say({ type: "pe:ready" });
</script>`;

type Said = Record<string, string | number | boolean>;
type Embed = Window & { heard: Said[]; say: (message: Said) => void };

test("every framed Place embeds the T3 conversation, and the frame's requests land in Pe with no reload", async () => {
  const owner = join(webRoot, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webRoot})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  process.env.PE_TOOLS_WEB_DIST = webRoot;
  const mod = await loadBundledPlugin();
  const asked: string[] = [];
  const harness = createMockPluginServer(
    () => ({ kind: "absent" }),
    (req, res) => {
      if (!req.url?.startsWith("/_t3/")) return false;
      asked.push(req.url);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(T3_STAND_IN);
      return true;
    },
  );
  await mod.default(harness.host);
  try {
    const { port, base } = await harness.listen();
    harness.fireListening(port);
    const browser = await openBrowser({ mode: "headless" });
    try {
      const page = await browser.page();
      const errors: string[] = [];
      let at = "";
      page.subscribe(({ method, params }) => {
        const event = params as {
          type?: string;
          args?: { value?: unknown; description?: string }[];
          exceptionDetails?: { text?: string; exception?: { description?: string } };
          entry?: { level?: string; text?: string; url?: string };
        };
        if (method === "Runtime.exceptionThrown")
          errors.push(
            `${at} exception: ${event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text}`,
          );
        if (method === "Runtime.consoleAPICalled" && event.type === "error")
          errors.push(
            `console: ${event.args?.map((arg) => arg.value ?? arg.description).join(" ")}`,
          );
        if (method === "Log.entryAdded" && event.entry?.level === "error")
          errors.push(`log: ${event.entry.text} ${event.entry.url ?? ""}`);
      });
      await page.send("Runtime.enable");
      await page.send("Log.enable");
      const embedded = () =>
        page.evaluate(() => {
          const frame = document.querySelector<HTMLIFrameElement>("[data-t3-embed] iframe");
          return {
            path: location.pathname,
            frame: frame?.getAttribute("src") ?? null,
            destination:
              frame?.contentWindow?.location.pathname +
              (frame?.contentWindow?.location.search ?? ""),
            heard: JSON.parse(
              JSON.stringify((frame?.contentWindow as Embed | null)?.heard ?? null),
            ) as Said[] | null,
          };
        });
      const say = (message: Said) =>
        page.evaluate((sent: Said) => {
          const frame = document.querySelector<HTMLIFrameElement>("[data-t3-embed] iframe");
          (frame!.contentWindow as Embed).say(sent);
          return true;
        }, message);

      for (const path of ["/", "/fans", "/rooms", "/ops", "/design-system"]) {
        at = path;
        const navigation = await page.send("Page.navigate", { url: `${base}${path}` });
        expect(navigation.errorText, path).toBeUndefined();
        await expect.poll(embedded, { timeout: 30_000, message: path }).toMatchObject({
          frame: `${base}/pe/sign-in?${HOST_RUNTIME_SERVICE_QUERY}=${resolveDesktopHostConfig().serviceName}`,
          destination: "/_t3/?embed=pea",
          heard: [{ type: "pe:theme", mode: expect.stringMatching(/^(dark|light)$/) }],
        });
      }
      at = "/find";
      await page.send("Page.navigate", { url: `${base}/find` });
      await expect
        .poll(() =>
          page.evaluate(() => ({
            find: document.querySelector('input[aria-label="Find in Revit"]') !== null,
            frame: document.querySelector("iframe") !== null,
          })),
        )
        .toEqual({ find: true, frame: false });
      await page.send("Page.navigate", { url: `${base}/fans` });
      await expect.poll(embedded, { timeout: 30_000 }).toMatchObject({ heard: [{}] });
      expect(asked.every((url) => url === "/_t3/?embed=pea")).toBe(true);

      await page.evaluate(() => {
        const frame = document.querySelector<HTMLIFrameElement>("[data-t3-embed] iframe");
        Object.assign(window, { stayed: true });
        Object.assign(frame!.contentWindow!, { stayed: true });
        return true;
      });
      await say({ type: "pe:navigate", href: "/pe/rooms", at: Date.now() });
      await expect
        .poll(() =>
          page.evaluate(() => ({
            path: location.pathname,
            page: (window as Window & { stayed?: boolean }).stayed === true,
            frame:
              (
                document.querySelector<HTMLIFrameElement>("[data-t3-embed] iframe")
                  ?.contentWindow as (Window & { stayed?: boolean }) | null
              )?.stayed === true,
          })),
        )
        .toEqual({ path: "/rooms", page: true, frame: true });
      await say({ type: "pe:navigate", href: "/fans" });
      await expect
        .poll(() =>
          page.evaluate(() => ({
            path: location.pathname,
            page: (window as Window & { stayed?: boolean }).stayed === true,
            frame:
              (
                document.querySelector<HTMLIFrameElement>("[data-t3-embed] iframe")
                  ?.contentWindow as (Window & { stayed?: boolean }) | null
              )?.stayed === true,
          })),
        )
        .toEqual({ path: "/fans", page: true, frame: true });

      const shown = () =>
        page.evaluate(() => ({
          tutorial: document.querySelector("#pe-manual:popover-open") !== null,
          find: document.querySelector<HTMLElement>("[data-r4-desk]")?.inert === true,
        }));
      expect(await shown()).toEqual({ tutorial: false, find: false });
      await say({ type: "pe:chord", chord: "teach" });
      await expect.poll(shown).toMatchObject({ tutorial: true });
      await say({ type: "pe:chord", chord: "teach" });
      await expect.poll(shown).toMatchObject({ tutorial: false });
      await say({ type: "pe:chord", chord: "find", shift: true });
      await expect.poll(shown).toMatchObject({ find: true });
      await say({ type: "pe:chord", chord: "find", shift: true });
      await expect.poll(shown).toMatchObject({ find: false });

      await gestures(page).press("Alt+/");
      await expect.poll(shown).toMatchObject({ tutorial: true });

      await say({ type: "pe:navigate", href: "/rooms", extra: true });
      await say({ type: "something-else" });
      expect((await embedded()).path).toBe("/fans");

      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  } finally {
    await harness.closeAll();
  }
}, 180_000);
