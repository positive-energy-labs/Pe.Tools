import { gestures, openBrowser } from "@pe/browser";
import type { CellLike } from "@pe/host-contracts/agent";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import {
  bootHost,
  DOC_KEY,
  jsonReply,
  openMcpSession,
  rawHttp,
  SESSION_ID,
} from "./action-host.ts";
import { typeOverUnansweredSave } from "./unanswered-save.ts";

const examples = resolve(import.meta.dirname, "../../../../examples/pods");
const shots = process.env.PE_POD_EXAMPLES_SHOTS ?? join(tmpdir(), "pe-pod-examples");
const pages = [
  {
    pod: "document-profiler",
    page: "profile",
    cell: "maxElements",
    box: '[data-cell="maxElements"]',
    first: "2000",
    second: "3000",
    third: "3500",
    peas: 4000,
    kept: Number,
    key: "Enter",
    clash: "maxElements changed to 4000 while you were typing. Press Enter again to save 3000.",
  },
  {
    pod: "snowdon-ducts",
    page: "tour",
    cell: "note",
    box: "#note",
    first: "Level 2 return reads low",
    second: "Level 2 return is fine",
    third: "Level 2 return reads high",
    peas: "Pea measured 14 fittings",
    kept: String,
    key: "Ctrl+Enter",
    clash:
      "Shared note changed to Pea measured 14 fittings while you were typing. Press Ctrl+Enter to save Level 2 return is fine.",
  },
  {
    pod: "document-profiler",
    page: "profile",
    cell: "note",
    box: '[data-cell="note"]',
    first: "Level 2 is slow",
    second: "Level 3 is slow",
    third: "Level 4 is slow",
    peas: "Pea found 40 links",
    kept: String,
    key: "Ctrl+Enter",
    clash:
      "Note changed to Pea found 40 links while you were typing. Press Ctrl+Enter to save Level 3 is slow.",
  },
];

test.each(pages)(
  "Chromium: $pod $cell: opens with no model, keeps a typed value for one model over a reload, undoes only the person's own and shows Pea's",
  async ({ pod, page: name, cell, box, first, second, third, peas, kept, key: saves, clash }) => {
    const owner = join(webClient, "pe-web-build.json");
    expect(
      existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
      `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
    ).toBe(resolveDesktopHostConfig().serviceName);
    mkdirSync(shots, { recursive: true });
    const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-pod-examples-"));
    const pods = join(isolatedRoot, "user-home", "Pods");
    mkdirSync(pods, { recursive: true });
    cpSync(join(examples, pod), join(pods, pod), { recursive: true });
    const host = await bootHost({
      isolatedRoot,
      webRoot: webClient,
      mcpSessions: new Map([
        [
          "pea-bearer",
          {
            thread: "thr-examples",
            turn: "turn-examples",
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner" as const,
          },
        ],
      ]),
      exchange: (_session, request) => {
        const { requestId = randomUUID(), key } = JSON.parse(request.body || "{}");
        return jsonReply(
          { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
          409,
        );
      },
    });
    const browser = await openBrowser({ mode: "headless" });
    try {
      const tab = await browser.page();
      await tab.send("Page.enable");
      await tab.send("Emulation.setDeviceMetricsOverride", {
        width: 1200,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const input = gestures(tab);
      const at = (selector: string) =>
        tab.evaluate((where) => {
          const found = document
            .querySelector("iframe")
            ?.contentDocument?.querySelector<HTMLInputElement>(where);
          return found ? { value: found.value ?? null, text: found.textContent } : null;
        }, selector);
      const value = async () => (await at(box))?.value;
      const said = async () => (await at("#kept"))?.text;
      const focus = (selector: string) =>
        tab.evaluate((where) => {
          const found = document
            .querySelector("iframe")!
            .contentDocument!.querySelector<HTMLInputElement>(where)!;
          found.scrollIntoView({ block: "center" });
          found.focus();
          if ("select" in found) found.select();
          return true;
        }, selector);
      const type = async (text: string) => {
        await focus(box);
        for (const key of text) await input.press(key);
      };
      const leave = () => input.press("Tab");
      const undo = async () => {
        await focus("#undo");
        await input.press("Enter");
      };
      const open = async (target?: string) => {
        await tab.send("Page.navigate", { url: "about:blank" });
        await tab.send("Page.navigate", {
          url: `${host.baseUrl}/pages/${pod}--${name}/${target ? `?target=${target}` : ""}`,
        });
        await expect.poll(() => at(`${box}:not(:disabled)`), { timeout: 30_000 }).not.toBe(null);
      };
      const work = async (target: string) =>
        JSON.parse(
          (
            await rawHttp(`${host.baseUrl}/pe/route-state/${pod}?target=${target}`, {
              headers: { authorization: "Bearer pea-bearer" },
            })
          ).text,
        ) as { revision: number; doc: Record<string, CellLike> };
      const proposed = async () => (await work(DOC_KEY)).doc[cell]?.suggestion;
      const stored = async (target: string = DOC_KEY) => (await work(target)).doc[cell]?.edit;

      await open();
      expect(await value()).toBe("");
      await type(first);
      await leave();
      await expect.poll(said).toMatch(/opened on no model, so it keeps no drafts/);
      expect(await value()).toBe(first);
      await input.shot(join(shots, `${pod}-0-no-model.png`));

      await open(DOC_KEY);
      expect(await value()).toBe("");
      await type(first);
      await leave();
      await expect.poll(stored).toMatchObject({ value: kept(first), by: "human" });
      await open(DOC_KEY);
      await expect.poll(value).toBe(first);
      await input.shot(join(shots, `${pod}-1-kept-after-reload.png`));

      await type(second);
      await undo();
      await expect.poll(stored).toMatchObject({ value: kept(first) });
      await expect.poll(value).toBe(first);
      await input.shot(join(shots, `${pod}-2-undone.png`));

      const pageHolds = async () =>
        JSON.parse(
          await tab.evaluate(async (id) => {
            const own = document.querySelector("iframe")!.contentWindow as never as {
              eval(name: string): Promise<{ get(name: string): unknown }>;
            };
            return JSON.stringify((await own.eval("kept")).get(id) ?? null);
          }, cell),
        );
      for (const again of [first, third]) {
        await typeOverUnansweredSave(tab, {
          save: async () => {
            await type(second);
            await leave();
          },
          type: () => type(again),
          redrawn: () => expect.poll(pageHolds).toMatchObject({ value: kept(second) }),
          saveAgain: leave,
        });
        await expect.poll(stored).toMatchObject({ value: kept(again) });
        expect(await value()).toBe(again);
        expect(await said()).toBe("");
      }

      const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
      await type(second);
      const edited = await pea.callTool("pe_do", {
        key: `route:${pod}.edit`,
        documentKey: DOC_KEY,
        session: SESSION_ID,
        expectedRevision: (await work(DOC_KEY)).revision,
        input: { edits: [{ target: { at: "cell", product: pod, cell }, value: peas }] },
      });
      expect(edited.parsed, edited.text).toMatchObject({ ok: true, result: { ok: true } });
      await expect.poll(proposed).toMatchObject({ value: peas, by: "pea" });
      await expect
        .poll(pageHolds)
        .toMatchObject({ value: kept(third), by: "human", suggestion: { value: peas, by: "pea" } });
      expect(await value()).toBe(second);
      await leave();
      await expect.poll(said).toBe(clash);
      expect(await proposed()).toMatchObject({ value: peas });
      expect(await value()).toBe(second);
      await input.shot(join(shots, `${pod}-${cell}-3-pea-changed-it.png`));
      await focus(box);
      await leave();
      expect(await proposed()).toMatchObject({ value: peas });
      await focus(box);
      await input.press(saves);
      await expect.poll(stored).toMatchObject({ value: kept(second), by: "human" });

      await undo();
      await expect.poll(proposed).toMatchObject({ value: peas, by: "pea" });
      await expect.poll(value).toBe(String(peas));
      expect(await stored("doc-another-model")).toBeUndefined();
    } finally {
      await browser.close();
      await host.close();
    }
  },
  120_000,
);
