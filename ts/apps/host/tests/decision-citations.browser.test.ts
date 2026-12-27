import { gestures, openBrowser } from "@pe/browser";
import {
  decisionKey,
  decisionsReadingSchema,
  decisionSubject,
  sourceRevisionRecord,
  uniqueIdSchema,
} from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { DOC_KEY, SESSION_ID } from "./action-host.ts";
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

test("Chromium: manual PDF citation opens inline at its region, returns to exact cell selection and focus, and source revision flags discrepancy without mutating model or work", async () => {
  mkdirSync(shots, { recursive: true });
  const host = await bootRooms({ webRoot: webClient, plans: [] });
  const browser = await openBrowser({ mode: "headless" });
  const fan1 = decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse("fan-1") });
  const fan2 = decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse("fan-2") });
  const fan1Key = decisionKey({ product: "rooms", cell: "supply-cfm", subject: fan1 });
  const fan2Key = decisionKey({ product: "rooms", cell: "supply-cfm", subject: fan2 });
  const region = { left: 0.12, top: 0.2, width: 0.42, height: 0.18 };
  const manualSha = sha256Hex(readFileSync(manual));
  try {
    for (const [key, label, value] of [
      [fan1Key, "Fan supply airflow", "450"],
      [fan2Key, "Control fan airflow", "300"],
    ] as const) {
      const recorded = await host.act("decisions.record", {
        decision: { kind: "value", key, label, value, unit: "cfm", why: "Schedule basis" },
        saw: [],
      });
      expect(recorded, recorded.error).toMatchObject({ state: "succeeded" });
    }

    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const input = gestures(page);
    const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    await page.send("Page.navigate", { url: `${host.baseUrl}/settings?section=host` });
    await expect
      .poll(() => input.type({ role: "textbox", name: "Project folder" }, FOLDER))
      .toMatchObject({ outcome: "done" });
    await expect
      .poll(() => input.click({ role: "button", name: "open folder" }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(text).toContain("Fan supply airflow");
    await expect.poll(text).toContain("Control fan airflow");

    await expect
      .poll(() => input.click({ role: "button", name: "Cite PDF for Fan supply airflow" }))
      .toMatchObject({ outcome: "done" });
    const setField = async (name: string, value: string) => {
      await expect
        .poll(() =>
          page.evaluate(
            ({ fieldName, next }) => {
              const el = document.querySelector<HTMLInputElement>(
                `input[aria-label="${fieldName}"]`,
              );
              if (!el) return false;
              const setter = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value",
              )?.set;
              setter?.call(el, next);
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              return el.value === next;
            },
            { fieldName: name, next: value },
          ),
        )
        .toBe(true);
    };
    await setField("PDF path for Fan supply airflow", manual);
    await setField("PDF page for Fan supply airflow", "2");
    await setField("Supports for Fan supply airflow", "450 CFM at 0.6 in");
    await setField("Region left for Fan supply airflow", String(region.left));
    await setField("Region top for Fan supply airflow", String(region.top));
    await setField("Region width for Fan supply airflow", String(region.width));
    await setField("Region height for Fan supply airflow", String(region.height));
    await expect
      .poll(() => input.click({ role: "button", name: "Attach citation" }))
      .toMatchObject({ outcome: "done" });

    await expect.poll(text).toContain("from lbp.pdf, page 2 for 450 CFM at 0.6 in");
    const afterCite = decisionsReadingSchema.parse(await host.decisions());
    const fan1Entry = afterCite.decisions.find(
      (entry) => entry.key.subject === fan1 && entry.key.cell === "supply-cfm",
    )!;
    expect(fan1Entry.inEffect?.decision).toMatchObject({
      kind: "value",
      value: "450",
      unit: "cfm",
      citations: [
        {
          sha256: manualSha,
          label: "lbp.pdf",
          page: 2,
          mediaType: "application/pdf",
          region,
          supports: "450 CFM at 0.6 in",
        },
      ],
    });

    const urlBefore = await page.evaluate(() => location.href);
    await expect
      .poll(() => input.click({ role: "button", name: /Inspect lbp\.pdf, page 2/ }))
      .toMatchObject({ outcome: "done" });

    await expect
      .poll(() =>
        page.evaluate(() => {
          const dialog = document.querySelector<HTMLDialogElement>("dialog[data-evidence-viewer]");
          const frame = dialog?.querySelector<HTMLIFrameElement>(
            "iframe[data-evidence-frame='pdf']",
          );
          const overlay = dialog?.querySelector<HTMLElement>("[data-evidence-region]");
          const cell = dialog?.querySelector<HTMLElement>("[data-evidence-cell]");
          return {
            open: dialog?.open ?? false,
            href: location.href,
            src: frame?.getAttribute("src") ?? "",
            cell: cell?.dataset.evidenceCell ?? "",
            region: overlay
              ? {
                  page: overlay.dataset.regionPage ?? null,
                  left: overlay.style.left,
                  top: overlay.style.top,
                  width: overlay.style.width,
                  height: overlay.style.height,
                  text: overlay.textContent?.trim() ?? null,
                }
              : null,
          };
        }),
      )
      .toMatchObject({
        open: true,
        href: urlBefore,
        src: expect.stringMatching(new RegExp(`/pe/citations/${manualSha}\\?.*#page=2$`)),
        cell: `${fan1}:supply-cfm`,
        region: {
          page: "2",
          left: "12%",
          top: "20%",
          width: "42%",
          height: "18%",
          text: "p.2 · 450 CFM at 0.6 in",
        },
      });

    const iframeStatus = await page.evaluate(async () => {
      const src = document
        .querySelector<HTMLIFrameElement>("iframe[data-evidence-frame='pdf']")!
        .getAttribute("src")!;
      const response = await fetch(src.split("#")[0]!);
      return { status: response.status, type: response.headers.get("content-type") };
    });
    expect(iframeStatus).toEqual({ status: 200, type: "application/pdf" });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const dialog = document.querySelector<HTMLDialogElement>("dialog[data-evidence-viewer]");
          const frame = dialog?.querySelector<HTMLIFrameElement>(
            "iframe[data-evidence-frame='pdf']",
          );
          return {
            opacity: dialog ? getComputedStyle(dialog).opacity : "0",
            loaded: frame?.dataset.frameLoaded ?? "false",
          };
        }),
      )
      .toEqual({ opacity: "1", loaded: "true" });
    await input.shot(join(shots, "2-evidence-viewer-region.png"));

    const activeCellState = () =>
      page.evaluate(() => {
        const dialog = document.querySelector<HTMLDialogElement>("dialog[data-evidence-viewer]");
        const active = document.activeElement as HTMLElement | null;
        const sibling = document.querySelector<HTMLElement>(
          '[data-decision="Control fan airflow"]',
        );
        return {
          open: dialog?.open ?? false,
          row: active?.dataset.cellRow ?? null,
          column: active?.dataset.cellColumn ?? null,
          selected: active?.dataset.selected ?? null,
          ariaSelected: active?.getAttribute("aria-selected") ?? null,
          siblingSelected: sibling?.getAttribute("aria-selected") ?? null,
        };
      });

    await expect
      .poll(() => input.click({ role: "button", name: "Return to cell" }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(activeCellState).toEqual({
      open: false,
      row: fan1,
      column: "supply-cfm",
      selected: "true",
      ariaSelected: "true",
      siblingSelected: "false",
    });

    await expect
      .poll(() => input.click({ role: "button", name: /Inspect lbp\.pdf, page 2/ }))
      .toMatchObject({ outcome: "done" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.querySelector<HTMLDialogElement>("dialog[data-evidence-viewer]")?.open ??
            false,
        ),
      )
      .toBe(true);
    await input.press("Escape");
    await expect.poll(activeCellState).toEqual({
      open: false,
      row: fan1,
      column: "supply-cfm",
      selected: "true",
      ariaSelected: "true",
      siblingSelected: "false",
    });

    const workBefore = await host.work("rooms");
    const askedBefore = host.asked.length;
    const fan1ShaBefore = fan1Entry.inEffect!.sha256;

    const revisedPdf = join(host.isolatedRoot, "lbp-rev-b.pdf");
    writeFileSync(revisedPdf, Buffer.concat([readFileSync(manual), Buffer.from("\n% rev B\n")]));
    const revisedSha = sha256Hex(readFileSync(revisedPdf));
    expect(revisedSha).not.toBe(manualSha);

    const revisionResult = await host.act("decisions.record", {
      decision: sourceRevisionRecord({
        label: "lbp.pdf",
        path: revisedPdf,
        supersedes: manualSha,
        page: 2,
        region,
        revisedValue: "500",
        unit: "cfm",
        supports: "500 CFM at 0.6 in",
        why: "Vendor issued Rev B fan curve",
      }),
      saw: [],
    });
    expect(revisionResult, revisionResult.error).toMatchObject({ state: "succeeded" });

    await expect
      .poll(() =>
        page.evaluate(() => {
          const row = document.querySelector<HTMLElement>('[data-decision="Fan supply airflow"]');
          const flag = row?.querySelector<HTMLElement>("[data-discrepancy]");
          return {
            kind: flag?.dataset.discrepancy ?? null,
            text: flag?.textContent?.replace(/\s+/g, " ").trim() ?? "",
          };
        }),
      )
      .toMatchObject({
        kind: "contradicted",
        text: expect.stringContaining("Contradicted · source revised"),
      });
    const rowText = await page.evaluate(() =>
      document
        .querySelector<HTMLElement>('[data-decision="Fan supply airflow"]')!
        .innerText.replace(/\s+/g, " "),
    );
    expect(rowText).toContain("450 cfm");
    expect(rowText).toContain("500 cfm");
    expect(rowText).toContain("500 CFM at 0.6 in");
    expect(rowText).toContain("model unchanged");

    await expect
      .poll(() => input.click({ role: "button", name: /Inspect lbp\.pdf, page 2/ }))
      .toMatchObject({ outcome: "done" });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const viewer = document.querySelector<HTMLElement>("dialog[data-evidence-viewer]");
          const banner = viewer?.querySelector<HTMLElement>("[data-discrepancy]");
          return {
            kind: banner?.dataset.discrepancy ?? null,
            text: banner?.innerText.replace(/\s+/g, " ") ?? "",
          };
        }),
      )
      .toMatchObject({
        kind: "contradicted",
        text: expect.stringContaining("Model and staged work unchanged"),
      });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const dialog = document.querySelector<HTMLDialogElement>("dialog[data-evidence-viewer]");
          const frame = dialog?.querySelector<HTMLIFrameElement>(
            "iframe[data-evidence-frame='pdf']",
          );
          return {
            opacity: dialog ? getComputedStyle(dialog).opacity : "0",
            loaded: frame?.dataset.frameLoaded ?? "false",
          };
        }),
      )
      .toEqual({ opacity: "1", loaded: "true" });
    await input.shot(join(shots, "3-evidence-discrepancy.png"));

    await expect
      .poll(() => input.click({ role: "button", name: "View revised source" }))
      .toMatchObject({ outcome: "done" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document
              .querySelector<HTMLIFrameElement>("iframe[data-evidence-frame='pdf']")
              ?.getAttribute("src") ?? "",
        ),
      )
      .toMatch(new RegExp(`/pe/citations/${revisedSha}\\?.*#page=2$`));

    await expect
      .poll(() => input.click({ role: "button", name: "Return to cell" }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(activeCellState).toEqual({
      open: false,
      row: fan1,
      column: "supply-cfm",
      selected: "true",
      ariaSelected: "true",
      siblingSelected: "false",
    });

    const afterRevision = decisionsReadingSchema.parse(await host.decisions());
    const fan1After = afterRevision.decisions.find(
      (entry) => entry.key.subject === fan1 && entry.key.cell === "supply-cfm",
    )!;
    expect(fan1After.inEffect?.sha256).toBe(fan1ShaBefore);
    expect(fan1After.inEffect?.decision).toMatchObject({
      kind: "value",
      value: "450",
      unit: "cfm",
      citations: [{ sha256: manualSha }],
    });
    expect((await host.work("rooms")).revision).toBe(workBefore.revision);
    expect(host.asked.length).toBe(askedBefore);
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);

test("Chromium: a Pea proposal is visible on its own and beside an existing decision until reviewed", async () => {
  const host = await bootRooms({ webRoot: webClient, plans: [] });
  const browser = await openBrowser({ mode: "headless" });
  try {
    const pea = await host.pea();
    const key = decisionKey({
      product: "rooms",
      cell: "supply-cfm",
      subject: decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse("fan-1") }),
    });
    const read = async () =>
      decisionsReadingSchema
        .parse(await host.decisions())
        .decisions.find((row) => row.key.subject === key.subject);
    const propose = async (value: number) => {
      const result = await pea.callTool("pe_do", {
        key: "op:decisions.record",
        documentKey: DOC_KEY,
        session: SESSION_ID,
        input: {
          decision: {
            kind: "value",
            key,
            label: "Fan flow",
            value,
            unit: "CFM",
            why: "Schedule basis",
          },
          saw: (await read())?.replaces ?? [],
        },
      });
      expect(result.parsed, result.text).toMatchObject({ ok: true });
    };
    await propose(200);
    expect((await read())?.inEffect).toBeNull();
    const page = await browser.page();
    await page.send("Page.enable");
    const input = gestures(page);
    const text = () => page.evaluate(() => document.body.innerText);
    await page.send("Page.navigate", { url: `${host.baseUrl}/settings?section=host` });
    await expect
      .poll(() => input.type({ role: "textbox", name: "Project folder" }, FOLDER))
      .toMatchObject({ outcome: "done" });
    await expect
      .poll(() => input.click({ role: "button", name: "open folder" }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(text).toContain("Pea suggestion awaiting review");
    await expect
      .poll(() => input.click({ role: "button", name: "Accept 200 CFM" }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(read).toMatchObject({
      waiting: null,
      inEffect: {
        decision: { value: 200, proposedBy: { kind: "pea" }, acceptedBy: expect.any(String) },
      },
    });
    await propose(150);
    await expect.poll(text).toContain("Accept 150 CFM");
    expect(await read()).toMatchObject({
      inEffect: {
        decision: { value: 200, proposedBy: { kind: "pea" }, acceptedBy: expect.any(String) },
      },
      waiting: { decision: { value: 150 } },
    });
    await expect
      .poll(() => input.click({ role: "button", name: "Keep 200 CFM" }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(read).toMatchObject({
      waiting: null,
      inEffect: {
        decision: { value: 200, proposedBy: { kind: "pea" }, acceptedBy: expect.any(String) },
      },
    });
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);
