import { gestures, openBrowser } from "@pe/browser";
import { subjectCode, uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { importShippedPods } from "../src/installed-pods.ts";
import { reconcilePackageChanges } from "../src/pod-index.ts";
import { bootHost, DOC_KEY, jsonReply, rawHttp, SESSION_ID } from "./action-host.ts";
import { wheelToSetting } from "./settings-grid.ts";
import { typeOverUnansweredSave } from "./unanswered-save.ts";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const shots = process.env.PE_POD_CELLS_SHOTS ?? join(tmpdir(), "pe-pod-cells");
const POD = "snowdon-circuits";
const mine = "aaaaaaaa-1111-2222-3333-444444444444-0000a001";
const peas = "bbbbbbbb-1111-2222-3333-444444444444-0000b002";
const tour = (target: string) => `/pages/${POD}--tour/?target=${encodeURIComponent(target)}`;

test("Chromium: a person and Pea each keep a choice in snowdon-circuits, the person undoes only their own, a restart keeps both and another model shows neither", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-pod-cells-"));
  const pods = join(isolatedRoot, "user-home", "Pods");
  mkdirSync(pods, { recursive: true });
  cpSync(join(repoRoot, "examples", "pods", POD), join(pods, POD), { recursive: true });
  const boot = () =>
    bootHost({
      isolatedRoot,
      webRoot: webClient,
      mcpSessions: new Map([
        [
          "pea-bearer",
          {
            thread: "thr-cells",
            turn: "turn-cells",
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
  let host = await boot();
  const browser = await openBrowser({ mode: "headless" });
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1400,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const input = gestures(page);
    const open = async (path: string) => {
      await page.send("Page.navigate", { url: `${host.baseUrl}${path}` });
      await expect
        .poll(
          () =>
            page.evaluate(async () => {
              const framed = document.querySelector("iframe")?.contentWindow as
                | (Window & { pe?: { cells(): Promise<unknown> }; cells?: unknown })
                | undefined;
              if (!framed?.pe || !framed.document.querySelector("#app")?.childElementCount)
                return framed?.document.querySelector("#app")?.textContent || false;
              framed.cells = await framed.pe.cells();
              return true;
            }),
          { timeout: 30_000 },
        )
        .toBe(true);
    };
    const cells = async <T = unknown>(run: string) =>
      JSON.parse(
        await page.evaluate(
          async (body) =>
            JSON.stringify(
              (await new Function("cells", `return (async () => ${body})()`)(
                (document.querySelector("iframe")!.contentWindow as never as { cells: unknown })
                  .cells,
              )) ?? null,
            ),
          run,
        ),
      ) as T;
    const kept = async () => {
      await cells("cells.refresh()");
      const rows = await cells<{ element: string; value: unknown; by: string }[]>(
        "cells.elements('overrides')",
      );
      return rows.toSorted((a, b) => a.element.localeCompare(b.element));
    };

    await open(tour(DOC_KEY));

    const pea = { authorization: "Bearer pea-bearer", "content-type": "application/json" };
    const peaEdits = async (state: string, target: object, value: unknown) => {
      const work = JSON.parse(
        (await rawHttp(`${host.baseUrl}/pe/route-state/${state}`, { headers: pea })).text,
      );
      const staged = await rawHttp(`${host.baseUrl}/pe/cells/edit`, {
        method: "POST",
        headers: pea,
        body: JSON.stringify({
          product: POD,
          edits: [{ target, value }],
          seen: [work.handle],
          meta: { surface: { kind: "route", id: POD }, gestureId: randomUUID() },
        }),
      });
      expect(JSON.parse(staged.text)).toMatchObject({ ok: true });
    };
    const peaSets = (length: string) =>
      peaEdits(
        `${POD}?target=${encodeURIComponent(DOC_KEY)}`,
        {
          at: "cell",
          product: POD,
          cell: "overrides",
          subject: subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse(peas) }),
        },
        { length },
      );
    expect(await cells("cells.elements('overrides')")).toEqual([]);
    await peaSets("120");
    await expect
      .poll(() => cells("cells.elements('overrides')"))
      .toEqual([{ element: peas, suggestion: { value: { length: "120" }, by: "pea" } }]);
    expect(await cells(`cells.set('overrides', { size: '10' }, '${mine}')`)).toEqual({ ok: true });
    const both = [
      { element: mine, value: { size: "10" }, by: "human" },
      { element: peas, suggestion: { value: { length: "120" }, by: "pea" } },
    ];
    expect(await kept()).toEqual(both);

    expect(await cells(`cells.set('overrides', { size: 10 }, '${mine}')`)).toMatchObject({
      ok: false,
      refused: [{ cell: "overrides", at: mine, reason: expect.stringContaining("not a value") }],
    });

    expect(await cells("cells.undo()")).toMatchObject({ ok: true });
    expect(await kept()).toEqual([both[1]]);
    expect(await cells("cells.undo()")).toMatchObject({ ok: false });
    expect(await kept()).toEqual([both[1]]);
    expect(await cells(`cells.set('overrides', { size: '10' }, '${mine}')`)).toEqual({ ok: true });

    expect(await cells("cells.get('target')")).toEqual({ value: 3, by: "default" });
    expect(await cells("cells.set('target', '4')")).toEqual({ ok: true });
    expect(await cells("cells.get('target')")).toEqual({
      value: 3,
      by: "default",
      staged: [{ tier: "user", value: 4, by: "human" }],
    });
    await input.shot(join(shots, "0-tour-on-cells.png"));

    const LENGTH = "One-way length · ft";
    const frame = async <T = unknown>(run: string) =>
      JSON.parse(
        await page.evaluate(
          async (body) =>
            JSON.stringify(
              (await new Function("win", `return (async () => ${body})()`)(
                document.querySelector("iframe")!.contentWindow,
              )) ?? null,
            ),
          run,
        ),
      ) as T;
    const typed = () =>
      frame(
        `({ value: win.document.querySelector('[aria-label="${LENGTH}"]').value, focused: win.document.activeElement.getAttribute("aria-label") })`,
      );
    await frame(
      `{ const at = win.document.querySelector('[aria-label="${LENGTH}"]'); at.focus(); at.select(); }`,
    );
    await input.press("7");
    await input.press("5");
    await expect.poll(typed).toEqual({ value: "75", focused: LENGTH });

    await peaSets("140");
    both[1]!.suggestion!.value = { length: "140" };
    await expect
      .poll(async () =>
        (await cells<{ element: string }[]>("cells.elements('overrides')")).toSorted((a, b) =>
          a.element.localeCompare(b.element),
        ),
      )
      .toEqual(both);
    expect(await typed()).toEqual({ value: "75", focused: LENGTH });

    const settings = await browser.page();
    await settings.send("Page.enable");
    await settings.send("Page.navigate", { url: `${host.baseUrl}/settings?target=${DOC_KEY}` });
    const elsewhere = gestures(settings);
    const SETTING =
      '[data-sheet-cell="Voltage drop design target"] [role="gridcell"][aria-colindex="2"]';
    await expect
      .poll(
        async () => {
          const owner = 'select[aria-label="Setting owner"]';
          const picked = () =>
            settings.evaluate(
              (at) => document.querySelector<HTMLSelectElement>(at)?.value ?? null,
              owner,
            );
          if ((await picked()) === POD) return POD;
          await elsewhere.click(owner);
          await elsewhere.press("s");
          await elsewhere.press("Enter");
          return picked();
        },
        { timeout: 30_000, interval: 500 },
      )
      .toBe(POD);
    await wheelToSetting(settings, "Voltage drop design target");
    await expect.poll(() => elsewhere.click(SETTING)).toMatchObject({ outcome: "done" });
    await elsewhere.press("5");
    await elsewhere.press("Enter");
    await expect
      .poll(() => frame(`win.document.querySelector('[aria-label="Design target percent"]').value`))
      .toBe("5");
    expect(await typed()).toMatchObject({ value: "75" });

    const desk = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("section[data-desk-section]")].flatMap((section) =>
          [...section.querySelectorAll("[data-desk-work]")].map(
            (work) =>
              `${section.getAttribute("aria-label")}: ${work.querySelector("b")?.textContent}`,
          ),
        ),
      );
    await expect
      .poll(desk, { timeout: 30_000 })
      .toContain("Work without a Place: Snowdon Circuits");
    expect(await desk()).not.toContain("Closed or unavailable Work: Snowdon Circuits");
    await input.shot(join(shots, "2-desk-pod-work.png"));

    expect
      .soft(
        await cells(
          `Promise.all([cells.set('overrides', { size: '8' }, '${mine}'), cells.set('overrides', { size: '6' }, '${mine}')])`,
        ),
      )
      .toEqual([{ ok: true }, { ok: true }]);
    both[0]!.value = { size: "6" };
    expect.soft(await kept()).toEqual(both);

    const TARGET = "Design target percent";
    const at = (label: string) => `win.document.querySelector('[aria-label="${label}"]')`;
    const stagedTarget = async () =>
      (await cells<{ staged?: { value: number }[] }>("cells.get('target')")).staged?.[0]?.value;
    const said = () =>
      frame<string>(
        `[...win.document.querySelectorAll('[role="alert"]')].map((each) => each.textContent).join("|")`,
      );
    const quiet = await said();
    await frame(`{ ${at(TARGET)}.focus(); ${at(TARGET)}.select(); }`);
    for (const key of "12.5") await input.press(key);
    await input.press("Enter");
    await expect.poll(stagedTarget).toBe(12.5);
    expect(await said()).toBe(quiet);
    expect(await cells("cells.undo()")).toMatchObject({ ok: true });
    await expect.poll(stagedTarget).toBe(5);
    await expect.poll(() => frame(`${at(TARGET)}.value`)).toBe("5");

    await frame(`{ ${at(TARGET)}.focus(); ${at(TARGET)}.select(); }`);
    await input.press("7");
    await peaEdits(
      `settings?file=${encodeURIComponent(`user/Settings/${POD}.json`)}`,
      { at: "setting", tier: "user", owner: POD, path: ["target"] },
      9,
    );
    await expect
      .poll(() => cells("cells.get('target').staged[0]"))
      .toMatchObject({ value: 5, suggestion: { value: 9, by: "pea" } });
    await input.press("Enter");
    await expect
      .poll(said)
      .toContain("Design target changed to 9 while you were typing. Press Enter again to save 7.");
    expect(await frame(`${at(TARGET)}.value`)).toBe("7");
    expect(await stagedTarget()).toBe(5);
    await input.press("Enter");
    await expect.poll(stagedTarget).toBe(7);
    await expect.poll(said).toBe(quiet);

    const typeTarget = async (text: string) => {
      await frame(`{ ${at(TARGET)}.focus(); ${at(TARGET)}.select(); }`);
      for (const key of text) await input.press(key);
    };
    for (const again of ["7", "8"]) {
      await typeOverUnansweredSave(page, {
        save: async () => {
          await typeTarget("11");
          await input.press("Enter");
        },
        type: () => typeTarget(again),
        redrawn: () => expect.poll(stagedTarget).toBe(11),
        saveAgain: () => input.press("Enter"),
      });
      await expect.poll(stagedTarget).toBe(Number(again));
      expect(await said()).toBe(quiet);
    }
    await cells("cells.set('target', '7')");

    await host.close();
    host = await boot();
    await open(tour(DOC_KEY));
    expect(await kept()).toEqual(both);
    expect(await cells("cells.get('target')")).toMatchObject({ staged: [{ value: 7 }] });

    const read = async (target: string) =>
      JSON.parse(
        (await rawHttp(`${host.baseUrl}/pe/route-state/${POD}?target=${target}`, { headers: pea }))
          .text,
      ).doc.overrides;
    expect(Object.keys(await read(DOC_KEY))).toHaveLength(2);
    expect(await read("doc-another-model")).toEqual({});

    await page.send("Page.navigate", { url: `${host.baseUrl}/settings?target=${DOC_KEY}` });
    const owners = () =>
      page.evaluate(() =>
        [
          ...(document.querySelector<HTMLSelectElement>('select[aria-label="Setting owner"]')
            ?.options ?? []),
        ].map((option) => option.value),
      );
    await expect.poll(owners, { timeout: 30_000 }).toContain(POD);
    const chosen = () =>
      page.evaluate(
        () =>
          document.querySelector<HTMLSelectElement>('select[aria-label="Setting owner"]')?.value ??
          null,
      );
    expect(await owners()).toEqual(["ducts", "loads", "sizing", "hydronic", POD, "pea"]);
    await expect
      .poll(
        async () => {
          if ((await chosen()) === POD) return POD;
          await input.click('select[aria-label="Setting owner"]');
          await input.press("s");
          await input.press("Enter");
          return chosen();
        },
        { timeout: 20_000, interval: 500 },
      )
      .toBe(POD);
    const target = () =>
      page.evaluate(() => {
        const at = document.querySelector<HTMLElement>(
          '[data-sheet-cell="Voltage drop design target"] [role="gridcell"][aria-colindex="2"]',
        );
        return at && { text: at.innerText.trim(), staged: at.dataset.staged ?? null };
      });
    await wheelToSetting(page, "Voltage drop design target");
    await expect.poll(target, { timeout: 30_000 }).toMatchObject({ staged: "human" });
    expect((await target())?.text).toContain("7");
    await input.shot(join(shots, "1-pod-setting-in-settings.png"));
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);

test("Chromium: a Pod page catches Pea's edit that arrives while pe.cells is running its first read", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-pod-cells-first-read-"));
  const pods = join(isolatedRoot, "user-home", "Pods");
  mkdirSync(pods, { recursive: true });
  cpSync(join(repoRoot, "examples", "pods", POD), join(pods, POD), { recursive: true });

  let markHeld!: () => void;
  const readHeld = new Promise<void>((done) => {
    markHeld = done;
  });
  let releaseRead!: () => void;
  const released = new Promise<void>((done) => {
    releaseRead = done;
  });
  let held = false;
  let baseUrl = "";

  const host = await bootHost({
    isolatedRoot,
    webRoot: webClient,
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "thr-cells",
          turn: "turn-cells",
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
    onRequest: (req, res) => {
      const url = req.url ?? "";
      if (
        held ||
        req.method !== "GET" ||
        !url.startsWith("/pe/route-state/settings") ||
        !url.includes("user") ||
        req.headers["x-test-pass"] === "1"
      )
        return false;
      held = true;
      const forwardHeaders: Record<string, string> = { "x-test-pass": "1" };
      for (const [key, value] of Object.entries(req.headers)) {
        if (key.toLowerCase() === "accept-encoding") continue;
        if (typeof value === "string") forwardHeaders[key] = value;
        else if (Array.isArray(value)) forwardHeaders[key] = value.join(", ");
      }
      void (async () => {
        const reply = await rawHttp(`${baseUrl}${url}`, { headers: forwardHeaders });
        markHeld();
        await released;
        if (res.writableEnded || res.destroyed) return;
        const outHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(reply.headers)) {
          if (key.toLowerCase() !== "transfer-encoding") outHeaders[key] = value;
        }
        outHeaders["content-length"] = String(Buffer.byteLength(reply.text, "utf8"));
        res.writeHead(reply.status, outHeaders);
        res.end(reply.text);
      })();
      return true;
    },
  });
  baseUrl = host.baseUrl;
  const pea = {
    authorization: "Bearer pea-bearer",
    "content-type": "application/json",
    "x-test-pass": "1",
  };
  await importShippedPods();
  await reconcilePackageChanges();
  await rawHttp(
    `${host.baseUrl}/pe/capabilities?target=${encodeURIComponent(DOC_KEY)}&session=${encodeURIComponent(SESSION_ID)}`,
    { headers: pea },
  );
  const browser = await openBrowser({ mode: "headless" });
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Page.navigate", { url: `${host.baseUrl}${tour(DOC_KEY)}` });
    await readHeld;

    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const framed = document.querySelector("iframe")?.contentWindow as
              | (Window & { pe?: { events?: EventSource }; __workHeard?: number })
              | undefined;
            if (!framed?.pe?.events || framed.pe.events.readyState !== 1) return false;
            if (framed.__workHeard === undefined) {
              framed.__workHeard = 0;
              framed.pe.events.addEventListener("work", () => {
                framed.__workHeard = (framed.__workHeard ?? 0) + 1;
              });
            }
            return true;
          }),
        { timeout: 30_000 },
      )
      .toBe(true);

    const state = `settings?file=${encodeURIComponent(`user/Settings/${POD}.json`)}`;
    const work = JSON.parse(
      (await rawHttp(`${host.baseUrl}/pe/route-state/${state}`, { headers: pea })).text,
    );
    const staged = await rawHttp(`${host.baseUrl}/pe/cells/edit`, {
      method: "POST",
      headers: pea,
      body: JSON.stringify({
        product: POD,
        edits: [
          { target: { at: "setting", tier: "user", owner: POD, path: ["target"] }, value: 9 },
        ],
        seen: [work.handle],
        meta: { surface: { kind: "route", id: POD }, gestureId: randomUUID() },
      }),
    });
    expect(JSON.parse(staged.text)).toMatchObject({ ok: true });

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              document.querySelector("iframe")?.contentWindow as
                | (Window & { __workHeard?: number })
                | undefined
            )?.__workHeard ?? 0,
        ),
      )
      .toBeGreaterThanOrEqual(2);

    releaseRead();

    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const framed = document.querySelector("iframe")?.contentWindow;
            return (
              framed?.document.querySelector<HTMLInputElement>(
                '[aria-label="Design target percent"]',
              )?.value ?? null
            );
          }),
        { timeout: 10_000 },
      )
      .toBe("9");
  } finally {
    releaseRead();
    await browser.close();
    await host.close();
  }
}, 60_000);
