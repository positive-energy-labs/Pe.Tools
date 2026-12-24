import { gestures, openBrowser } from "@pe/browser";
import { decisionKey, decisionSubject, uniqueIdSchema } from "@pe/host-contracts/agent";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { bootRooms, FOLDER } from "./rooms-house-world.ts";

const shots = join(import.meta.dirname, "../../../../.artifacts/decision-citations");
const manual = join(
  import.meta.dirname,
  "../../../products/ducts/domain/src/fixtures/catalogs/price-lbp/lbp.pdf",
);
const active = (tag: string) => `${tag}<script>document.title = "ran"; window.ran = 1</script>`;

test("Chromium: a cited PDF and note open beside the decision, and cited HTML and SVG only download", async () => {
  mkdirSync(shots, { recursive: true });
  const host = await bootRooms({ webRoot: webClient, plans: [] });
  const html = join(host.isolatedRoot, "evil.html");
  writeFileSync(html, active("<!doctype html>"));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg">${active("")}</svg>`;
  const browser = await openBrowser({ mode: "headless" });
  try {
    const recorded = await host.act("decisions.record", {
      decision: {
        kind: "value",
        key: decisionKey({
          product: "rooms",
          cell: "note",
          subject: decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse("fan-1") }),
        }),
        label: "Fan size",
        value: "E100",
        why: "From the manual.",
        citations: [
          { path: manual, page: 2, supports: "175 CFM at 0.6 in" },
          { text: active("<b>plain</b>"), label: "note" },
          { path: html, mediaType: "text/html" },
          { text: svg, label: "evil.svg", mediaType: "image/svg+xml" },
        ],
      },
      saw: [],
    });
    expect(recorded, recorded.error).toMatchObject({ state: "succeeded" });

    const page = await browser.page();
    await page.send("Page.enable");
    const input = gestures(page);
    const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    await page.send("Page.navigate", { url: `${host.baseUrl}/settings?section=host` });
    await expect
      .poll(() => input.type({ role: "textbox", name: "Project folder" }, FOLDER))
      .toMatchObject({ outcome: "done" });
    await expect
      .poll(() => input.click({ role: "button", name: "open folder" }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(text).toContain("from lbp.pdf, page 2 for 175 CFM at 0.6 in");
    await page.evaluate(() => {
      document.querySelector("[data-decision]")!.scrollIntoView();
      return true;
    });
    await input.shot(join(shots, "1-citations.png"));

    const tabs = async () =>
      (await browser.targets()).filter(
        ({ type, url }) => type === "page" && url.includes("/pe/citations/"),
      );
    const open = async (name: RegExp) => {
      const before = new Set((await tabs()).map(({ id }) => id));
      expect(await input.click({ role: "link", name })).toMatchObject({ outcome: "done" });
      let opened: Awaited<ReturnType<typeof tabs>>[number] | undefined;
      await expect
        .poll(async () => {
          opened = (await tabs()).find(({ id }) => !before.has(id));
          return opened?.url;
        })
        .toBeTruthy();
      return browser.page({ targetId: opened!.id });
    };
    const pdf = await open(/lbp\.pdf/);
    await expect
      .poll(() => pdf.evaluate(() => [document.contentType, location.hash]))
      .toEqual(["application/pdf", "#page=2"]);
    const note = await open(/^note$/);
    await expect
      .poll(() =>
        note.evaluate(() => [
          document.contentType,
          document.body.innerText,
          String(Reflect.get(window, "ran")),
        ]),
      )
      .toEqual(["text/plain", active("<b>plain</b>"), "undefined"]);

    await page.bringToFront();
    for (const [name, body] of [
      ["evil.html", readFileSync(html, "utf8")],
      ["evil.svg", svg],
    ] as const) {
      const saved = await page.download(() => input.click({ role: "link", name }), {
        downloadDir: join(host.isolatedRoot, "downloads"),
      });
      expect(saved.filename).toBe(name);
      expect(readFileSync(saved.path, "utf8")).toBe(body);
    }
    expect(await page.evaluate(() => Reflect.get(window, "ran") ?? null)).toBeNull();
    expect(await page.evaluate(() => document.title)).not.toBe("ran");
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);
