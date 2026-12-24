import { gestures, openBrowser } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY, rawHttp } from "./action-host.ts";
import { bootRooms, reportBytes, reportRow } from "./rooms-house-world.ts";

const shots =
  process.env.PE_SHOTS ?? join(import.meta.dirname, "../../../../.artifacts/rooms-house");
const LONG = "Storage and Equipment Room North of the Lobby";
const id = (n: number) => `name:["${n}"]`;

test("Chromium: the House list matches a room to a load report, accepts its airflow, keeps or withdraws it against a revised report, and says when the report cannot be read", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  let refusal: string | null = null;
  const host = await bootRooms({
    webRoot: webClient,
    refusal: () => refusal,
    plans: [
      { view: "plan-1", level: "Level 1", name: "Level 1", rooms: ["Kitchen", "Hall", "Office"] },
      { view: "plan-2", level: "Level 2", name: "Level 2", rooms: ["Open Office", LONG] },
      { view: "plan-3", level: "Roof", name: "Roof", rooms: [], fails: "This plan has no level." },
    ],
  });
  const path = join(host.isolatedRoot, "clinic.r10");
  const report = (kitchen: number) =>
    writeFileSync(
      path,
      reportBytes([
        reportRow(1, "Kitchen", kitchen, 150),
        reportRow(2, "Hall north", 40, 30),
        reportRow(3, "Hall south", 60, 50),
        reportRow(4, "Offices", 300, 200),
        reportRow(5, "Plant", 190, 210),
      ]),
    );
  report(120);
  const browser = await openBrowser({ mode: "headless" });
  let failed: (() => Promise<void>) | undefined;
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    const resize = (width: number) =>
      page.send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      });
    await resize(1600);
    const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    const shoot = async (name: string) => {
      const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
        data: string;
      };
      writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
    };
    failed = () => shoot("failed");
    const input = gestures(page);
    const press = (name: string | RegExp) =>
      expect
        .poll(() => input.click({ role: "button", name }), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });
    const says = (words: string) => expect.poll(text, { timeout: 8_000 }).toContain(words);
    const room = async (name: string) =>
      (await host.house()).rooms.find((row) => row.name === name)!;
    const kitchen = await room("Kitchen");
    const open = () =>
      page.send("Page.navigate", {
        url:
          host.baseUrl +
          routeAddress("rooms").link(
            {
              view: "plan-1",
              room: { kind: "ids", ids: [subjectRefCodeSchema.parse(kitchen.subject)] },
            },
            { target: DOC_KEY },
          ),
      });

    await open();
    await says("Rooms missing from this list · Roof · Roof:");
    await says("Kitchen in the load report");
    await shoot("1-list");
    const firstRoom = () =>
      page.evaluate(
        () =>
          document.querySelector('[aria-label="Rooms of the house"] [role=gridcell]:nth-child(2)')
            ?.textContent ?? "",
      );
    expect(await firstRoom()).toBe("Kitchen");
    await press("room");
    await expect.poll(firstRoom).toBe("Hall");
    await press("room ↑");
    await press("room ↓");

    const choose = async () => {
      const cell = { role: "textbox", name: "Load report file" };
      await expect
        .poll(() => input.click(cell), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });
      await page.evaluate(() => {
        (document.activeElement as HTMLInputElement).select();
        return true;
      });
      await page.send("Input.insertText", { text: path });
      await input.press("Enter");
    };
    await choose();
    await says("5 in the report not matched: 101 Kitchen");
    await page.evaluate(() => {
      const add = document.querySelector<HTMLSelectElement>(
        'select[aria-label="Add a report room to Kitchen"]',
      )!;
      add.value = 'name:["1"]';
      return add.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await says("4 in the report not matched");
    for (const [name, parts] of [
      ["Hall", [{ id: id(2) }, { id: id(3) }]],
      ["Office", [{ id: id(4) }]],
      ["Open Office", [{ id: id(4) }]],
      [LONG, [{ id: id(5) }]],
    ] as const) {
      const row = await room(name);
      await host.act("rooms.match", { room: row.subject, parts: [...parts], saw: row.matchSaw });
    }
    await says("104 Offices is 2 rooms here; give each its share");
    await says("heating is 150");
    await says("heating is 210");
    await shoot("2-matched-heating-larger");
    const airflows = (scrolled: boolean) =>
      page.evaluate((toEnd) => {
        const grid = document.querySelector('[aria-label="Rooms of the house"]')!;
        const scroller = grid.closest("[data-scroll]")!;
        scroller.scrollLeft = toEnd ? scroller.scrollWidth : 0;
        const pane = scroller.getBoundingClientRect();
        const inside = (el: Element, box: DOMRect) => {
          const text = document.createRange();
          text.selectNodeContents(el);
          const { left, right } = text.getBoundingClientRect();
          return left >= box.left && right <= box.left + scroller.clientWidth && right <= box.right;
        };
        return [...grid.querySelectorAll("[data-tone=caution]")].map((warning) => {
          const cell = warning.closest("[role=gridcell]")!;
          const values = [...cell.parentElement!.children].slice(5, 8);
          return [...values, warning].map((el) => [
            el.textContent,
            inside(el, pane) && inside(el, el.closest("[role=gridcell]")!.getBoundingClientRect()),
          ]);
        });
      }, scrolled);
    const readable = [
      [
        ["120", true],
        ["150", true],
        ["120", true],
        ["heating is 150", true],
      ],
      [
        ["190", true],
        ["210", true],
        ["190", true],
        ["heating is 210", true],
      ],
    ];
    const headerOffsets = () =>
      page.evaluate(() => {
        const grid = document.querySelector('[aria-label="Rooms of the house"]')!;
        const heads = [...grid.querySelectorAll("[role=columnheader]")];
        return [...grid.querySelectorAll("[data-tone=caution]")].map((warning) =>
          [...warning.closest("[role=row]")!.children]
            .slice(5, 8)
            .map((cell, i) =>
              Math.abs(
                cell.getBoundingClientRect().right - heads[i + 5]!.getBoundingClientRect().right,
              ),
            ),
        );
      });
    const offsets = await headerOffsets();
    expect(offsets).toHaveLength(2);
    expect(Math.max(...offsets.flat())).toBeLessThanOrEqual(1);
    expect(await airflows(false)).toEqual(readable);
    await resize(1280);
    await expect.poll(() => airflows(true), { timeout: 8_000 }).toEqual(readable);
    await shoot("2-matched-heating-larger-1280");
    await resize(1600);
    await airflows(false);
    await page.evaluate(() => {
      const buttons = document.querySelectorAll<HTMLButtonElement>('button[aria-label^="Accept "]');
      for (const button of buttons) button.click();
      return buttons.length;
    });
    for (const [name, cfm] of [
      ["Kitchen", 120],
      ["Hall", 100],
    ] as const)
      await expect
        .poll(async () => (await room(name)).accepted.map((value) => value.cfm), { timeout: 8_000 })
        .toEqual([cfm]);
    await says("from clinic.r10");
    const cited = await page.evaluate(() => {
      const link = document.querySelector<HTMLAnchorElement>('a[href^="/pe/citations/"]')!;
      return link.href;
    });
    const { headers, text: opened } = await rawHttp(cited, {
      headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", accept: "text/html" },
    });
    expect(headers["content-disposition"]).toContain("clinic.r10");
    expect(opened).toBe(readFileSync(path, "utf8"));
    await shoot("3-accepted");

    report(140);
    await open();
    await says("from clinic.r10");
    expect(await text()).not.toContain("Needs review");
    await choose();
    await says("Needs review: 101 Kitchen actual 120 → 140 cfm; 101 Kitchen cooling 120 → 140 cfm");
    await shoot("4-needs-review");
    const desk = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("iframe")]
          .map((frame) => frame.contentDocument?.body.innerText.replace(/\s+/g, " "))
          .join(" "),
      );
    await expect.poll(desk, { timeout: 8_000 }).toContain("Hospital.rvt");
    expect(await desk()).not.toMatch(/Work without a Place|not written/);
    expect((await room("Kitchen")).accepted.map(({ cfm }) => cfm)).toEqual([120]);

    await press("Keep 120 cfm for Kitchen against clinic.r10");
    await expect.poll(text, { timeout: 8_000 }).not.toContain("Needs review");
    expect(await room("Kitchen")).toMatchObject({
      accepted: [{ cfm: 120 }],
      review: { state: "unchanged" },
      offer: { CFMSupplyActual: 140 },
    });
    await shoot("4-kept-against-the-new-report");
    await press("Withdraw 120 cfm for Kitchen");
    await expect.poll(async () => (await room("Kitchen")).accepted, { timeout: 8_000 }).toEqual([]);
    await expect.poll(text, { timeout: 8_000 }).not.toContain("Withdraw 120");
    await shoot("4-withdrawn");

    await press("Accept actual 140 cfm for Kitchen");
    await says("recorded");
    await expect.poll(text, { timeout: 8_000 }).not.toContain("Needs review");
    expect((await room("Kitchen")).accepted.map(({ cfm }) => cfm)).toEqual([140]);

    const theirs = await host.coworker(await room("Kitchen"), 165);
    await says("165");
    expect(await room("Kitchen")).toMatchObject({ inEffect: theirs, accepted: [{ cfm: 165 }] });
    await shoot("5-coworker-without-a-reload");
    renameSync(host.project, `${host.project}-away`);
    await host.documentChanged(2);
    await says("Pe is using the last rulings this computer read from it");
    await says("165");
    await shoot("6-folder-offline");
    renameSync(`${host.project}-away`, host.project);

    refusal = "Pe.Rhvac.Tool timed out after 120s";
    report(150);
    await host.chooseReport(path);
    await says("Can't check: Pe.Rhvac.Tool timed out after 120s");
    await says("The load report cannot be read here: Pe.Rhvac.Tool timed out after 120s");
    await shoot("7-cant-check");
  } catch (error) {
    await failed?.();
    throw error;
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);
