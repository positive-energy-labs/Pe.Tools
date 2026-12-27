import { gestures, openBrowser } from "@pe/browser";
import { routeAddress } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY, SESSION_ID } from "./action-host.ts";
import { regionCode } from "@pe/rooms-contract/product";
import { bootRooms } from "./rooms-house-world.ts";

const shots =
  process.env.PE_SHOTS ?? join(import.meta.dirname, "../../../../.artifacts/takeoffs-choices");
const VIEW = "plan-1";
const MODEL = "C:/models/Hospital.rvt";
const [NORTH, SOUTH] = ["Region North", "Region South"];
const GRID = `[role=grid][aria-label="Regions on the chosen plans"]`;

async function openTakeoffs() {
  const owner = JSON.parse(readFileSync(join(webClient, "pe-web-build.json"), "utf8"));
  expect(owner.service, `Build @pe/web for this checkout first (${webClient})`).toBe(
    resolveDesktopHostConfig().serviceName,
  );
  mkdirSync(shots, { recursive: true });
  const revit: { held?: PromiseWithResolvers<void>; waiting: number } = { waiting: 0 };
  const sent: { items: { uniqueId: string; name: string; systemTag: string }[] }[] = [];
  const regions = [NORTH, SOUTH].map((name, index) => ({
    elementId: 11 + index,
    typeName: name,
    view: "Level 1",
    viewUniqueId: VIEW,
    color: "10,20,30",
    sqft: 100 + index,
    uniqueId: `region-${index}`,
    blob: "",
    loops: [
      [
        [0, 0],
        [12, 0],
        [12, 8],
        [0, 8],
      ],
    ],
  }));
  const host = await bootRooms({
    documentPath: MODEL,
    webRoot: webClient,
    plans: [{ view: VIEW, level: "Level 1", name: "Level 1", rooms: [] }],
    native: {
      "takeoffs.candidates": () => {
        const gate = revit.held;
        if (!gate) return { regions };
        revit.waiting++;
        return Effect.promise(() => gate.promise).pipe(Effect.as({ regions }));
      },
      "takeoffs.snapshot": () => ({
        reading: { at: MODEL, version: null, observedAt: "2026-01-02T03:04:05.000Z" },
        snapshot: { status: { systems: [] }, zoneFrs: [], regionsByZone: {}, unreadable: [] },
      }),
      "takeoffs.record-replacements": () => ({ regions: null, registry: null }),
      "takeoffs.adopt": (body: (typeof sent)[number]) => {
        sent.push(body);
        return { adopted: body.items.map(({ uniqueId }) => ({ elementId: 11, uniqueId })) };
      },
    },
  });
  const browser = await openBrowser({ mode: "headless" });
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `{
        const ask = window.fetch;
        window.fetch = async (...args) => {
          const answer = await ask(...args);
          if (new URL(answer.url).pathname === "/pe/route-state/takeoffs")
            answer.clone().json().then(({ revision }) => { window.workRevision = revision; });
          return answer;
        };
      }`,
  });
  const input = gestures(page);
  const drawn = () =>
    page.evaluate(
      (grid) =>
        [...document.querySelectorAll(`${grid} > div > [role=row]`)].map((row) => {
          const [tick, name, tag] = [...row.querySelectorAll("input")];
          return { label: name!.ariaLabel, name: name!.value, tag: tag!.value, on: tick!.checked };
        }),
      GRID,
    );
  const reloaded = async (revision: number) => {
    await expect
      .poll(async () => (await host.work("takeoffs")).revision, { timeout: 8_000 })
      .toBe(revision);
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "workRevision")), { timeout: 8_000 })
      .toBe(revision);
    await page.evaluate(
      () => new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
  };
  const review = () =>
    page.evaluate(() => document.querySelector<HTMLElement>(":popover-open")?.innerText ?? "");
  const press = (name: string) =>
    expect
      .poll(() => input.click({ role: "button", name }), { timeout: 8_000 })
      .toMatchObject(done);
  await page.send("Page.navigate", {
    url: host.baseUrl + routeAddress("takeoffs").link({ views: [VIEW] }, { target: DOC_KEY }),
  });
  return { host, browser, input, drawn, reloaded, review, press, revit, sent };
}

const done = { outcome: "done" };
const row = (region: string, tag = "", on = false) => ({
  label: `Name of ${region}`,
  name: region,
  tag,
  on,
});
const field = (index: number, label: string) =>
  `${GRID} > div > [role=row]:nth-child(${index + 1}) input[aria-label^="${label}"]`;

async function withTakeoffs(
  name: string,
  drive: (world: Awaited<ReturnType<typeof openTakeoffs>>) => Promise<void>,
) {
  const world = await openTakeoffs();
  try {
    await expect.poll(world.drawn, { timeout: 15_000 }).toEqual([row(NORTH), row(SOUTH)]);
    await drive(world);
  } catch (error) {
    await world.input.shot(join(shots, `${name}-failed.png`)).catch(() => undefined);
    throw error;
  } finally {
    world.revit.held?.resolve();
    await world.browser.close();
    await world.host.close();
  }
}

test(
  "Chromium: a typed region name survives a system tag or a tick entered before Revit answers again, and adopt writes the new name",
  () =>
    withTakeoffs("both-edits", async ({ host, input, drawn, reloaded, revit, sent, press }) => {
      revit.held = Promise.withResolvers<void>();
      expect(await input.type(field(0, "Name"), " wing")).toMatchObject(done);
      await input.press("Tab");
      await reloaded(1);
      await expect.poll(() => revit.waiting, { timeout: 8_000 }).toBeGreaterThan(0);
      expect(await input.type(field(0, "System tag"), "S-1")).toMatchObject(done);
      await input.press("Tab");
      await reloaded(2);
      expect(await input.type(field(1, "Name"), " wing")).toMatchObject(done);
      await input.press("Tab");
      await reloaded(3);
      for (const index of [0, 1]) {
        expect(await input.click(field(index, "Select"))).toMatchObject(done);
        await reloaded(4 + index);
      }
      revit.held.resolve();
      revit.held = undefined;
      const kept = [row(`${NORTH} wing`, "S-1", true), row(`${SOUTH} wing`, "", true)];
      await expect.poll(drawn, { timeout: 8_000 }).toEqual(kept);
      const { rows } = await host.value("takeoffs.adoption", { views: [VIEW] });
      expect(rows).toMatchObject([
        { name: `${NORTH} wing`, systemTag: "S-1", checked: true },
        { name: `${SOUTH} wing`, systemTag: "", checked: true },
      ]);
      expect(await drawn()).toEqual(kept);
      await input.shot(join(shots, "both-edits-kept.png"));

      await press("adopt");
      await press("apply");
      await expect.poll(() => sent.length, { timeout: 8_000 }).toBe(1);
      expect(sent[0]!.items).toMatchObject([
        { uniqueId: "region-0", name: `${NORTH} wing`, systemTag: "S-1" },
        { uniqueId: "region-1", name: `${SOUTH} wing`, systemTag: "" },
      ]);
    }),
  120_000,
);

test(
  "Chromium: adopt pressed before Revit answers again reviews and writes the typed name",
  () =>
    withTakeoffs(
      "adopt-early",
      async ({ host, input, drawn, reloaded, review, revit, sent, press }) => {
        expect(await input.click(field(0, "Select"))).toMatchObject(done);
        await reloaded(1);
        await expect.poll(drawn, { timeout: 8_000 }).toEqual([row(NORTH, "", true), row(SOUTH)]);

        revit.held = Promise.withResolvers<void>();
        revit.waiting = 0;
        expect(await input.type(field(0, "Name"), " wing")).toMatchObject(done);
        await input.press("Tab");
        await reloaded(2);
        await expect.poll(() => revit.waiting, { timeout: 8_000 }).toBeGreaterThan(0);
        await press("adopt");
        await expect
          .poll(async () => (await host.work("takeoffs")).revision, { timeout: 8_000 })
          .toBe(3);
        revit.held.resolve();
        revit.held = undefined;
        await expect.poll(review, { timeout: 8_000 }).toContain("(region-0)");
        await input.shot(join(shots, "adopt-early.png"));
        expect(await review()).toContain(`${NORTH} wing (region-0)`);
        await press("apply");
        await expect.poll(() => sent.length, { timeout: 8_000 }).toBe(1);
        expect(sent[0]!.items).toMatchObject([{ uniqueId: "region-0", name: `${NORTH} wing` }]);
      },
    ),
  120_000,
);

test(
  "Chromium: typing a region's first name back before Revit answers again keeps the first name",
  () =>
    withTakeoffs("name-back", async ({ host, input, drawn, reloaded, revit }) => {
      revit.held = Promise.withResolvers<void>();
      expect(await input.type(field(1, "Name"), " b")).toMatchObject(done);
      await input.press("Tab");
      await reloaded(1);
      await expect.poll(() => revit.waiting, { timeout: 8_000 }).toBeGreaterThan(0);
      await input.press("Backspace", { target: field(1, "Name") });
      await input.press("Backspace");
      await input.press("Tab");
      await expect.poll(drawn).toMatchObject([row(NORTH), { name: SOUTH }]);
      revit.held.resolve();
      revit.held = undefined;
      const { rows } = await host.value("takeoffs.adoption", { views: [VIEW] });
      expect(rows).toMatchObject([{ name: NORTH }, { name: SOUTH }]);
      await expect.poll(drawn, { timeout: 8_000 }).toEqual([row(NORTH), row(SOUTH)]);
    }),
  120_000,
);

test(
  "Chromium: a suggested region name waits for review before adopt",
  () =>
    withTakeoffs("pea-suggests", async ({ host, input, drawn, reloaded, press, sent }) => {
      const pea = await host.pea();
      const suggest = async (index: number, value: string) => {
        const revision = (await host.work("takeoffs")).revision;
        const answer = await pea.callTool("pe_do", {
          key: "route:takeoffs.edit",
          documentKey: DOC_KEY,
          session: SESSION_ID,
          expectedRevision: revision,
          input: {
            edits: [
              {
                target: {
                  at: "cell",
                  product: "takeoffs",
                  cell: "adoptName",
                  subject: regionCode(`region-${index}`),
                },
                value,
              },
            ],
          },
        });
        expect(answer.parsed, answer.text).toMatchObject({ ok: true });
        await reloaded(revision + 1);
      };
      expect(await input.type(field(0, "Name"), " wing")).toMatchObject(done);
      await input.press("Tab");
      await reloaded(1);
      await input.click(field(0, "Select"));
      await reloaded(2);
      await suggest(0, "Pea lobby");
      await input.click({ role: "button", name: "adopt" });
      expect((await host.doc("takeoffs")).writeIntent?.["takeoffs.adopt"]).toBeUndefined();
      expect(await drawn()).toEqual([row(`${NORTH} wing`, "", true), row(SOUTH)]);
      await press(`Reject Pea's values for ${NORTH} wing`);
      await reloaded(4);
      await suggest(1, "Pea store");
      await press(`Accept Pea's values for ${SOUTH}`);
      await reloaded(6);
      await input.click(field(1, "Select"));
      await reloaded(7);
      await press("adopt");
      await press("apply");
      await expect
        .poll(() => sent[0]?.items)
        .toMatchObject([{ name: `${NORTH} wing` }, { name: "Pea store" }]);
    }),
  120_000,
);
