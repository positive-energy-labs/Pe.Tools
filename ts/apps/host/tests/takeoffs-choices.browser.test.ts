import { gestures, openBrowser } from "@pe/browser";
import { routeAddress } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY } from "./action-host.ts";
import { bootRooms } from "./rooms-house-world.ts";

const shots =
  process.env.PE_SHOTS ?? join(import.meta.dirname, "../../../../.artifacts/takeoffs-choices");
const VIEW = "plan-1";
const MODEL = "C:/models/Hospital.rvt";
const ORIGIN = "Region";

test("Chromium: a typed region name survives a system tag or a tick entered while the row is still the old one, and adopt writes the new name", async () => {
  const owner = JSON.parse(readFileSync(join(webClient, "pe-web-build.json"), "utf8"));
  expect(owner.service, `Build @pe/web for this checkout first (${webClient})`).toBe(
    resolveDesktopHostConfig().serviceName,
  );
  mkdirSync(shots, { recursive: true });
  let held: PromiseWithResolvers<void> | undefined;
  let waiting = 0;
  const sent: { items: { uniqueId: string; name: string; systemTag: string }[] }[] = [];
  const regions = ["North", "South"].map((name, index) => ({
    elementId: 11 + index,
    typeName: `${ORIGIN} ${name}`,
    view: "Level 1",
    viewUniqueId: VIEW,
    color: "10,20,30",
    sqft: 100 + index,
    uniqueId: `region-${name.toLowerCase()}`,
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
        const gate = held;
        if (!gate) return { regions };
        waiting++;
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
  try {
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
      page.evaluate(() =>
        [
          ...document.querySelectorAll(
            `[role=grid][aria-label="Regions on the chosen plans"] > div > [role=row]`,
          ),
        ].map((row) => {
          const [tick, name, tag] = [...row.querySelectorAll("input")];
          return { label: name!.ariaLabel, name: name!.value, tag: tag!.value, on: tick!.checked };
        }),
      );
    const row = (region: string, name = region, tag = "", on = false) => ({
      label: `Name of ${region}`,
      name,
      tag,
      on,
    });
    const reloaded = async (revision: number) => {
      await expect
        .poll(async () => (await host.work("takeoffs")).revision, { timeout: 8_000 })
        .toBe(revision);
      await expect
        .poll(() => page.evaluate(() => Reflect.get(window, "workRevision")), { timeout: 8_000 })
        .toBe(revision);
      await page.evaluate(
        () =>
          new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
    };
    const done = { outcome: "done" };
    const [north, south] = regions.map(({ typeName }) => typeName) as [string, string];

    await page.send("Page.navigate", {
      url: host.baseUrl + routeAddress("takeoffs").link({ views: [VIEW] }, { target: DOC_KEY }),
    });
    await expect.poll(drawn, { timeout: 15_000 }).toEqual([row(north), row(south)]);

    held = Promise.withResolvers<void>();
    expect(await input.type({ name: `Name of ${north}` }, " wing")).toMatchObject(done);
    await input.press("Tab");
    await reloaded(1);
    await expect.poll(() => waiting, { timeout: 8_000 }).toBeGreaterThan(0);
    expect(await input.type({ name: `System tag of ${north}` }, "S-1")).toMatchObject(done);
    await input.press("Tab");
    await reloaded(2);
    expect(await input.type({ name: `Name of ${south}` }, " wing")).toMatchObject(done);
    await input.press("Tab");
    await reloaded(3);
    for (const [index, name] of [north, south].entries()) {
      expect(await input.click({ name: `Select ${name} in Level 1` })).toMatchObject(done);
      await reloaded(4 + index);
    }
    expect(await drawn()).toEqual([
      row(north, `${north} wing`, "S-1"),
      row(south, `${south} wing`),
    ]);

    held.resolve();
    held = undefined;
    await expect
      .poll(drawn, { timeout: 8_000 })
      .toEqual([
        row(`${north} wing`, `${north} wing`, "S-1", true),
        row(`${south} wing`, `${south} wing`, "", true),
      ]);
    const { rows } = await host.value("takeoffs.adoption", { views: [VIEW] });
    expect(rows).toMatchObject([
      { name: `${north} wing`, systemTag: "S-1", checked: true },
      { name: `${south} wing`, systemTag: "", checked: true },
    ]);
    await input.shot(join(shots, "both-edits-kept.png"));

    expect(await input.click({ role: "button", name: "adopt" })).toMatchObject(done);
    await expect
      .poll(() => input.click({ role: "button", name: "apply" }), { timeout: 8_000 })
      .toMatchObject(done);
    await expect.poll(() => sent.length, { timeout: 8_000 }).toBe(1);
    expect(sent[0]!.items).toMatchObject([
      { uniqueId: "region-north", name: `${north} wing`, systemTag: "S-1" },
      { uniqueId: "region-south", name: `${south} wing`, systemTag: "" },
    ]);
  } catch (error) {
    await gestures(await browser.page())
      .shot(join(shots, "failed.png"))
      .catch(() => undefined);
    throw error;
  } finally {
    held?.resolve();
    await browser.close();
    await host.close();
  }
}, 120_000);
