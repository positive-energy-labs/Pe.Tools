import { gestures, openBrowser } from "@pe/browser";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cellEditVersion,
  routeAddress,
  subjectRefCodeSchema,
  type CellWrite,
} from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY } from "./action-host.ts";
import { bootFans, FAN, fanWorld, TERMINAL } from "./fans-put-back-world.ts";

const shots =
  process.env.FANS_REVIEW_OUT ?? join(import.meta.dirname, "../../../../.artifacts/fans-review");
const at = (cell: string, subject: string) => ({
  at: "cell" as const,
  product: "fans",
  cell,
  subject,
});
const flow = at("equipmentFlows", FAN);
const esp = at("ratedEsp", FAN);
const terminal = at("terminalDrops", TERMINAL);

test("Chromium: a person reviews Pea's Fans edits as one group, and undo, recorded Work and the write summary agree", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const host = await bootFans(fanWorld(), webClient);
  const browser = await openBrowser({ mode: "headless" });
  let failed: (() => Promise<void>) | undefined;
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    const shoot = async (name: string) => {
      await page.evaluate(() =>
        Promise.all(
          document.getAnimations().map(({ finished }) => finished.catch(() => null)),
        ).then(() => null),
      );
      const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
        data: string;
      };
      writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
      writeFileSync(join(shots, `${name}.txt`), await text());
    };
    failed = async () => {
      await shoot("failed");
      writeFileSync(join(shots, "failed.txt"), await text());
    };
    const input = gestures(page);
    const press = (name: string | RegExp) =>
      expect
        .poll(() => input.click({ role: "button", name }), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });
    const says = (words: string) => expect.poll(text, { timeout: 8_000 }).toContain(words);
    const items = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("[data-review-group]")].map((group) =>
          [...group.querySelectorAll<HTMLElement>("[data-review-item]")].map((item) =>
            item.innerText.replace(/\s+/g, " "),
          ),
        ),
      );
    const waiting = (groups: number[]) =>
      expect
        .poll(async () => (await items()).map((group) => group.length), { timeout: 8_000 })
        .toEqual(groups);
    const plain = async () => {
      const seen = await text();
      for (const raw of ["UniqueId:", "equipmentFlows", "terminalDrops", "fixture-"])
        expect(seen).not.toContain(raw);
    };
    const undo = async () => {
      const { revision } = await host.work();
      await press(/^Undo /);
      await says(` r${revision + 1} `);
      expect(await text()).not.toContain("Work moved to revision");
    };
    const summary = async (words: string | null, name: string) => {
      await press("Write to Revit");
      await says("cannot put back");
      await (words
        ? says(words)
        : expect.poll(text, { timeout: 8_000 }).not.toContain("Nobody has reviewed"));
      await plain();
      await shoot(name);
      await input.press("Escape");
      await expect.poll(text, { timeout: 8_000 }).not.toContain("cannot put back");
    };
    const pea = async (edits: CellWrite[], label: string) =>
      expect(await host.edit("pea", edits, label)).toMatchObject({ ok: true });

    await host.stageFlow(120);
    await pea(
      [
        { target: flow, value: 400 },
        { target: esp, value: { inWg: 0.5 } },
        { target: terminal, value: { inWg: 0.03 } },
      ],
      "Size FC-1",
    );
    const live =
      host.baseUrl +
      routeAddress("fans").link(
        { fan: { kind: "ids", ids: [subjectRefCodeSchema.parse(`${FAN}#port:0`)] } },
        { target: DOC_KEY },
      );
    await page.send("Page.navigate", { url: live });
    await waiting([3]);
    await shoot("1-group");
    const [group] = await items();
    expect(group).toEqual([
      "FC-1 · Unit airflow 120 cfm → 400 cfm Replaces your draft Accept Reject",
      "FC-1 · Unit rated ESP blank → 0.5 in-wg Accept Reject",
      "Duct node grille (1 of 2) · Terminal drop blank → 0.03 in-wg Accept Reject",
    ]);
    await plain();
    await summary("Nobody has reviewed 3 values from Pea.", "2-summary-3");

    const proposed = await host.doc();
    const refused = await host.edit(
      "pea",
      [
        {
          target: flow,
          review: "accept",
          expectedVersion: cellEditVersion(proposed.equipmentFlows[FAN].suggestion),
        },
      ],
      "Accept",
    );
    expect(refused).toMatchObject({ ok: false });
    const peas = (await host.timeline("pea")).undo;
    expect(peas).toMatchObject({ label: "Size FC-1" });
    const notPersons = await host.undo("person", peas);
    expect(notPersons).toMatchObject({ ok: false });
    expect(await host.doc()).toEqual(proposed);

    await press(/^Accept .*Unit rated ESP$/);
    await waiting([2]);
    const oneAccepted = await host.doc();
    const notPeas = await host.undo("pea", (await host.timeline("person")).undo);
    expect(notPeas).toMatchObject({ ok: false });
    for (const { error } of [notPersons, notPeas])
      expect(error).toBe("The Timeline changed. Nothing was restored.");
    expect(await host.doc()).toEqual(oneAccepted);
    await summary("Nobody has reviewed 2 values from Pea.", "3-summary-2");
    await press(/^Accept .*Terminal drop$/);
    await waiting([1]);
    await summary("Nobody has reviewed 1 value from Pea.", "4-summary-1");
    await press(/^Reject .*Unit airflow$/);
    await waiting([]);
    await shoot("5-reviewed");
    const reviewed = await host.doc();
    expect(reviewed.equipmentFlows[FAN].edit).toMatchObject({ value: 120, by: "human" });
    expect(reviewed.ratedEsp[FAN].edit).toMatchObject({ by: "pea", value: { inWg: 0.5 } });
    expect(reviewed.ratedEsp[FAN].edit.acceptedBy).toBeTruthy();
    await summary(null, "6-summary-0");

    const verdict = {
      at: "cell" as const,
      product: "duct-systems",
      cell: "assumptions",
      subject: "open-end:fixture-100:0",
    };
    const inDucts = (edits: CellWrite[]) => host.edit("pea", edits, "Rule", "duct-systems");
    expect(
      await inDucts([{ target: verdict, value: { kind: "verdict", verdict: "ignore" } }]),
    ).toMatchObject({ ok: true });
    await summary(
      "Nobody has reviewed 1 value from Pea on the Ducts page; review them there.",
      "6b-summary-ducts",
    );
    expect(await inDucts([{ target: verdict, value: null }])).toMatchObject({ ok: true });

    await undo();
    await waiting([1]);
    expect((await host.doc()).equipmentFlows[FAN]).toEqual(proposed.equipmentFlows[FAN]);
    await undo();
    await waiting([2]);
    await undo();
    await waiting([3]);
    expect(await host.doc()).toEqual(proposed);
    await shoot("7-undone");

    await press("Reject all 3 values");
    await waiting([]);
    expect((await host.doc()).equipmentFlows[FAN].edit).toMatchObject({ value: 120, by: "human" });
    await undo();
    await waiting([3]);
    await press("Accept all 3 values");
    await waiting([]);
    const accepted = await host.doc();
    const recorded = (await host.work()).revision;
    const point = await host.capture();
    expect(point.id, JSON.stringify(point)).toBeTruthy();

    await pea([{ target: flow, value: 410 }], "Resize FC-1");
    await waiting([1]);
    await says("Replaces a value you accepted");
    await summary("Nobody has reviewed 1 value from Pea.", "8-changed-after-accept");

    type Kind = "first read" | "restore write";
    const holding = new Set<Kind>();
    const held: { readonly kind: Kind; readonly requestId: string }[] = [];
    page.subscribe(({ method, params }) => {
      if (method !== "Fetch.requestPaused") return;
      const { requestId, request } = params as {
        requestId: string;
        request: { method: string; headers: Record<string, string> };
      };
      const restores = Object.keys(request.headers).some(
        (name) => name.toLowerCase() === "x-pe-history-restore",
      );
      const kind = restores
        ? request.method === "POST" && "restore write"
        : request.method === "GET" && "first read";
      if (kind && holding.has(kind)) held.push({ kind, requestId });
      else void page.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
    });
    const holds = (kind: Kind) => held.some((request) => request.kind === kind);
    const release = async (kind: Kind) => {
      holding.delete(kind);
      for (const request of held.filter((one) => one.kind === kind))
        await page
          .send("Fetch.continueRequest", { requestId: request.requestId })
          .catch(() => undefined);
    };
    const shownRevision = () =>
      page.evaluate(() => document.querySelector("[data-revision]")?.textContent ?? null);
    const restoreBeforeWorkLoads = async () => {
      held.length = 0;
      holding.add("first read");
      await page.send("Page.navigate", { url: `${live}&at=${point.id}` });
      await press("History");
      await expect.poll(() => holds("first read")).toBe(true);
      expect(await shownRevision()).toBe("");
      await press("Restore recorded Work");
    };
    const loadsRecorded = async () => {
      await release("first read");
      await expect.poll(shownRevision, { timeout: 8_000 }).toBe(`r${recorded}`);
    };
    await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/pe/route-state/fans*" }] });

    await restoreBeforeWorkLoads();
    await expect
      .poll(async () => (await host.doc()).equipmentFlows[FAN], { timeout: 8_000 })
      .toEqual(accepted.equipmentFlows[FAN]);
    expect((await host.doc()).ratedEsp).toEqual(accepted.ratedEsp);
    await loadsRecorded();
    await press("Return to live");
    await expect.poll(shownRevision, { timeout: 8_000 }).toBe(`r${(await host.work()).revision}`);
    await says("FC-1 · Unit airflow 400 cfm");
    await waiting([]);
    await shoot("9-restored");

    holding.add("restore write");
    await restoreBeforeWorkLoads();
    await expect.poll(() => holds("restore write")).toBe(true);
    await pea([{ target: flow, value: 420 }], "Overtake the Restore");
    const overtaken = await host.doc();
    await release("restore write");
    await says(`Work moved to revision ${(await host.work()).revision}`);
    await loadsRecorded();
    await shoot("10-restore-refused");
    expect(await host.doc()).toEqual(overtaken);
  } catch (error) {
    await failed?.();
    throw error;
  } finally {
    await browser.close();
    await host.close();
  }
}, 180_000);

test("Chromium: Restore recorded Work stays under the pointer while the History side panel finishes loading", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  const host = await bootFans(fanWorld(), webClient);
  const browser = await openBrowser({ mode: "headless" });
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const input = gestures(page);
    const press = (name: string | RegExp) =>
      expect
        .poll(() => input.click({ role: "button", name }), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });

    await host.stageFlow(120);
    expect(
      await host.edit(
        "pea",
        [
          { target: flow, value: 400 },
          { target: esp, value: { inWg: 0.5 } },
          { target: terminal, value: { inWg: 0.03 } },
        ],
        "Size FC-1",
      ),
    ).toMatchObject({ ok: true });
    const staged = await host.doc();
    expect(
      await host.edit(
        "person",
        [
          {
            target: flow,
            review: "accept",
            expectedVersion: cellEditVersion(staged.equipmentFlows[FAN].suggestion),
          },
          {
            target: esp,
            review: "accept",
            expectedVersion: cellEditVersion(staged.ratedEsp[FAN].suggestion),
          },
          {
            target: terminal,
            review: "accept",
            expectedVersion: cellEditVersion(staged.terminalDrops[TERMINAL].suggestion),
          },
        ],
        "Accept all 3",
      ),
    ).toMatchObject({ ok: true });
    const accepted = await host.doc();
    const recorded = (await host.work()).revision;
    const point = await host.capture();
    expect(point.id, JSON.stringify(point)).toBeTruthy();
    expect(await host.edit("pea", [{ target: flow, value: 410 }], "Resize FC-1")).toMatchObject({
      ok: true,
    });

    const live =
      host.baseUrl +
      routeAddress("fans").link(
        { fan: { kind: "ids", ids: [subjectRefCodeSchema.parse(`${FAN}#port:0`)] } },
        { target: DOC_KEY },
      );

    type Kind = "first read" | "compare";
    const holding = new Set<Kind>(["first read", "compare"]);
    const held: { readonly kind: Kind; readonly requestId: string }[] = [];
    page.subscribe(({ method, params }) => {
      if (method !== "Fetch.requestPaused") return;
      const { requestId, request } = params as {
        requestId: string;
        request: {
          method: string;
          url: string;
          headers: Record<string, string>;
          postData?: string;
        };
      };
      const isRouteState = request.url.includes("/pe/route-state/fans");
      const restores = Object.keys(request.headers).some(
        (name) => name.toLowerCase() === "x-pe-history-restore",
      );
      const isCompare =
        request.url.includes("/call") && Boolean(request.postData?.includes("decision.compare"));
      const kind: Kind | false =
        isRouteState && !restores && request.method === "GET"
          ? "first read"
          : isCompare && "compare";
      if (kind && holding.has(kind)) held.push({ kind, requestId });
      else void page.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
    });
    const holds = (kind: Kind) => held.some((request) => request.kind === kind);
    const release = async (kind: Kind) => {
      holding.delete(kind);
      for (const request of held.filter((one) => one.kind === kind))
        await page
          .send("Fetch.continueRequest", { requestId: request.requestId })
          .catch(() => undefined);
    };
    const shownRevision = () =>
      page.evaluate(() => document.querySelector("[data-revision]")?.textContent ?? null);
    await page.send("Fetch.enable", {
      patterns: [{ urlPattern: "*/pe/route-state/fans*" }, { urlPattern: "*/call*" }],
    });

    await page.send("Page.navigate", { url: `${live}&at=${point.id}` });
    await press("History");
    await expect.poll(() => holds("first read")).toBe(true);
    await expect.poll(() => holds("compare")).toBe(true);
    expect(await shownRevision()).toBe("");
    await expect
      .poll(() =>
        page.evaluate(async () => {
          await Promise.all(
            document.getAnimations().map(({ finished }) => finished.catch(() => null)),
          );
          const btn = document.querySelector('button[aria-label="Restore recorded Work"]');
          return Boolean(
            btn && btn.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
          );
        }),
      )
      .toBe(true);

    const before = await page.evaluate(() => {
      const btn = document.querySelector('button[aria-label="Restore recorded Work"]')!;
      const r = btn.getBoundingClientRect();
      return { y: r.y, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
    });

    const shiftCheck = page.evaluate(
      ({ cx, cy }) =>
        new Promise<{ afterY: number; hitRestore: boolean; hitText: string }>((resolve) => {
          const check = () => {
            if (!document.querySelector('[data-side-work="fans"]')) return false;
            const btn = document.querySelector('button[aria-label="Restore recorded Work"]');
            const afterY = btn ? btn.getBoundingClientRect().y : -1;
            const hit = document.elementFromPoint(cx, cy);
            const hitRestore = Boolean(hit?.closest('button[aria-label="Restore recorded Work"]'));
            resolve({
              afterY,
              hitRestore,
              hitText: (hit?.textContent ?? "").trim().slice(0, 80),
            });
            return true;
          };
          if (check()) return;
          const observer = new MutationObserver(() => {
            if (check()) observer.disconnect();
          });
          observer.observe(document.body, { childList: true, subtree: true });
          setTimeout(() => {
            observer.disconnect();
            resolve({ afterY: -1, hitRestore: false, hitText: "timeout" });
          }, 5_000);
        }),
      { cx: before.cx, cy: before.cy },
    );

    await release("compare");
    const shifted = await shiftCheck;
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: before.cx,
      y: before.cy,
    });
    await page.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: before.cx,
      y: before.cy,
      button: "left",
      clickCount: 1,
    });
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: before.cx,
      y: before.cy,
      button: "left",
      clickCount: 1,
    });

    expect(
      {
        shiftPx: Math.round(shifted.afterY - before.y),
        hitRestore: shifted.hitRestore,
        hitText: shifted.hitText,
      },
      "Restore recorded Work shifted out from under the pointer when SidePanel loaded",
    ).toMatchObject({ shiftPx: 0, hitRestore: true });
    await expect
      .poll(async () => (await host.doc()).equipmentFlows[FAN], { timeout: 8_000 })
      .toEqual(accepted.equipmentFlows[FAN]);
    await release("first read");
    await expect.poll(shownRevision, { timeout: 8_000 }).toBe(`r${recorded}`);
  } finally {
    await browser.close();
    await host.close();
  }
}, 60_000);
