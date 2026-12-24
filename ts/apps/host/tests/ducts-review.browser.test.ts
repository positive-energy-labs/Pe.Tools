import { gestures, openBrowser } from "@pe/browser";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  routeAddress,
  subjectCode,
  subjectRefCodeSchema,
  type CellWrite,
} from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY } from "./action-host.ts";
import { bootFans, FAN, fanWorld } from "./fans-put-back-world.ts";

const shots =
  process.env.DUCTS_REVIEW_OUT ?? join(import.meta.dirname, "../../../../.artifacts/ducts-review");
const DUCTS = "duct-systems";
const ROUGHNESS = "flex-roughness:Flex Duct Round";
const remove = (cell: string, key: string) => ({
  path: [cell, key, "edit"],
  value: { delete: true },
});
const WITHDRAWN = "proximity:fixture-100:0|fixture-4:0";
const stages: [cell: string, subject: string | undefined, value: any, says: string][] = [
  [
    "velocitySupplyFpm",
    undefined,
    1000,
    "Velocity limit supply 800 fpm → 1000 fpm Replaces your draft",
  ],
  ["splitPolicy", undefined, "proportional", "Split policy even → proportional"],
  [
    "assumptions",
    "open-end:fixture-4:0",
    { kind: "verdict", verdict: "capped" },
    "Duct node grille (1 of 2) port 0 · Open end no ruling → capped",
  ],
  [
    "assumptions",
    WITHDRAWN,
    { kind: "verdict", verdict: "ignore" },
    "FC-1 port 0 and duct node grille (1 of 2) port 0 · Inferred join no ruling → break the join Replaces your draft",
  ],
  [
    "assumptions",
    "component-drop:Fan Coil",
    { kind: "component-drop", inWg: 0.2 },
    "Fan Coil · Part drop blank → 0.2 in-wg",
  ],
  [
    "assumptions",
    "component-drop:proposed:fixture-100:0|fixture-4:0>straight",
    { kind: "component-drop", inWg: 0.1 },
    "FC-1 port 0 and duct node grille (1 of 2) port 0 · Proposed fitting drop straight through blank → 0.1 in-wg",
  ],
  [
    "assumptions",
    ROUGHNESS,
    { kind: "flex-roughness", ft: 0.003 },
    "Flex Duct Round · Flex roughness not read → 0.003 ft",
  ],
  [
    "assumptions",
    "fan-static:fixture-100",
    { kind: "fan-static", inWg: 0.4 },
    "FC-1 · Fan static blank → 0.4 in-wg",
  ],
  [
    "rules",
    "elbow-1d-le10",
    { table: "CD3-9" },
    "Round Elbow 1 D · D ≤ 10 in · Loss table CD3-2 → CD3-9",
  ],
  [
    "catalogs",
    '["Fan Coil",""]',
    { table: "price-lbp" },
    "Fan Coil · every type · Catalog table none → PRICE-LBP",
  ],
  [
    "ruleAssignments",
    "Odd Boot",
    { rule: "elbow-1d-le10" },
    "Odd Boot · Priced as each fitting's own match → Round Elbow 1 D · D ≤ 10 in",
  ],
  [
    "kinds",
    '["Fan Coil",""]',
    { kind: "air-handler" },
    "Fan Coil · every type · Unit kind fan coil → air handler",
  ],
  ["subject", "g1", [100, 4], "SA · FC-1 · Duct order none → FC-1, duct node grille (1 of 2)"],
  ["labelParameter", undefined, "Mark", "Parameter that names equipment PE_G___TagInstance → Mark"],
  ["workingPhase", undefined, "New Construction", "Working phase every phase → New Construction"],
  [
    "systemColours",
    undefined,
    {
      supply: "#112233",
      return: "#02bba4",
      exhaust: "#fea665",
      fresh: "#1cbcd5",
      unknown: "#808080",
    },
    "System colours supply: #0569a5 → #112233",
  ],
  [
    "writeIntent",
    undefined,
    { groups: [subjectCode({ keyKind: "group", key: "g1" })] },
    "Write scope none → SA · FC-1",
  ],
];
const edits: CellWrite[] = stages.map(([cell, subject, value]) => ({
  target: { at: "cell", product: DUCTS, cell, ...(subject && { subject }) },
  value,
}));

test("Chromium: a person reviews every kind of value Pea stages on the Ducts page, and the Fans write stops asking", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const host = await bootFans(fanWorld(), webClient);
  const browser = await openBrowser({
    mode: "headless",
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  let failed: (() => Promise<void>) | undefined;
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    const wide = (width: number) =>
      page.send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      });
    await wide(1600);
    const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    const input = gestures(page);
    const shoot = (name: string) => input.shot(join(shots, `${name}.png`));
    failed = async () => {
      await shoot("failed");
      writeFileSync(join(shots, "failed.txt"), await text());
    };
    const press = (name: string | RegExp) =>
      expect
        .poll(() => input.click({ role: "button", name }), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });
    const says = (words: string) => expect.poll(text, { timeout: 8_000 }).toContain(words);
    const items = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("[data-review-item]")].map((item) =>
          item.innerText.replace(/\s+/g, " ").replace(/ Accept Reject$/, ""),
        ),
      );
    const waiting = (count: number) =>
      expect.poll(async () => (await items()).length, { timeout: 8_000 }).toBe(count);
    const go = (url: string) => page.send("Page.navigate", { url: host.baseUrl + url });
    const landed = () =>
      expect
        .poll(() => page.evaluate(() => new URLSearchParams(location.search).has("place")), {
          timeout: 8_000,
        })
        .toBe(true);
    const openSystems = async () =>
      (await host.places())
        .filter((place) => place.route === DUCTS)
        .map((place) => place.fields.system ?? "none");
    const ducts = routeAddress(DUCTS).link(
      { system: { kind: "ids", ids: [subjectCode({ keyKind: "system-name", key: "SA" })] } },
      { target: DOC_KEY },
    );
    const fans = routeAddress("fans").link(
      { fan: { kind: "ids", ids: [subjectRefCodeSchema.parse(`${FAN}#port:0`)] } },
      { target: DOC_KEY },
    );
    const summary = async (words: string | null, name: string) => {
      await go(fans);
      await press("Write to Revit");
      await says("cannot put back");
      await (words
        ? says(words)
        : expect.poll(text, { timeout: 8_000 }).not.toContain("Nobody has reviewed"));
      await shoot(name);
    };

    await host.stageFlow(120);
    await host.stage(
      "Person drafts",
      [
        { path: ["velocitySupplyFpm", "edit"], value: { value: 800 } },
        { path: ["assumptions", WITHDRAWN, "edit"], value: { delete: true } },
      ],
      DUCTS,
    );
    await host.stage(
      "Withdraw a roughness",
      [{ path: ["assumptions", "flex-roughness:Old Flex", "edit"], value: { delete: true } }],
      DUCTS,
    );
    const [flexGone, kindGone, flexSet] = [
      await host.peaStages("Delete a roughness", [remove("assumptions", ROUGHNESS)], DUCTS),
      await host.peaStages("Delete a unit kind", [remove("kinds", '["Fan Coil",""]')], DUCTS),
      await host.edit(
        "pea",
        [
          {
            target: {
              at: "cell",
              product: DUCTS,
              cell: "assumptions",
              subject: "flex-roughness:Old Flex",
            },
            value: { kind: "flex-roughness", ft: 0.004 },
          },
        ],
        "Set a roughness",
        DUCTS,
      ),
    ];
    expect(JSON.parse(flexGone.text)).toMatchObject({ ok: true });
    expect(JSON.parse(kindGone.text)).toMatchObject({
      ok: false,
      error: "the patched document is invalid",
    });
    expect(flexSet).toMatchObject({ ok: true });
    await go(ducts);
    await waiting(2);
    expect((await items()).toSorted()).toEqual([
      "Flex Duct Round · Flex roughness not read → removed",
      "Old Flex · Flex roughness no roughness set → 0.004 ft Replaces your draft",
    ]);
    await shoot("8-deletes");
    await press("Reject Flex Duct Round · Flex roughness");
    await waiting(1);
    await press("Reject Old Flex · Flex roughness");
    await waiting(0);
    const drafted = await host.doc(DUCTS);
    await go(ducts);
    await says("Diagnostics");
    await waiting(0);
    expect(await text()).not.toContain("Pea proposes");
    await shoot("0-nothing-to-review");

    const staged = await host.edit("pea", edits, "Set up SA", DUCTS);
    expect(staged, JSON.stringify(staged)).toMatchObject({ ok: true });
    const proposed = await host.doc(DUCTS);
    await go(ducts);
    await waiting(stages.length);
    await expect
      .poll(async () => (await items()).toSorted(), { timeout: 8_000 })
      .toEqual(stages.map(([, , , words]) => words).toSorted());
    const list = await page.evaluate(
      () =>
        document.querySelector<HTMLElement>('[aria-label="Pea\'s values to review"]')!.outerHTML,
    );
    for (const raw of ["UniqueId:", "fixture-", "elbow-1d", "group:", "proximity:"])
      expect(list).not.toContain(raw);
    await shoot("1-list-1600");
    await wide(700);
    await shoot("2-list-700");
    const reject = (await input.locate({ role: "button", name: "Reject Velocity limit supply" }))!;
    const rulings = (await input.locate('[data-teach="e-inbox"]'))!;
    const outer = await page.evaluate(() => {
      const pane = document.querySelector('[data-teach="e-systems"]')!;
      return pane.closest(".flex-wrap")!.getBoundingClientRect().right;
    });
    expect(rulings.x + rulings.width).toBeLessThanOrEqual(outer + 1);
    expect(reject.x + reject.width).toBeLessThanOrEqual(rulings.x + rulings.width);
    await wide(1600);
    await press("Clear systems");
    await expect.poll(openSystems, { timeout: 8_000 }).toEqual(["none"]);
    await go(routeAddress(DUCTS).link({}, { target: DOC_KEY }));
    await landed();
    await says("Choose a system to see its rulings.");
    await expect
      .poll(async () => (await items()).toSorted(), { timeout: 8_000 })
      .toEqual(stages.map(([, , , words]) => words).toSorted());
    await summary(
      `Nobody has reviewed ${stages.length} values from Pea on the Ducts page; review them there.`,
      "3-fans-before",
    );

    await go(ducts);
    await waiting(stages.length);
    await press("Accept Split policy");
    await waiting(stages.length - 1);
    await press("Reject Velocity limit supply");
    await waiting(stages.length - 2);
    const oneEach = await host.doc(DUCTS);
    expect(oneEach.velocitySupplyFpm.edit).toEqual(drafted.velocitySupplyFpm.edit);
    expect(oneEach.splitPolicy.edit).toMatchObject({ value: "proportional", by: "pea" });
    expect(oneEach.splitPolicy.edit.acceptedBy).toBeTruthy();
    await press(/^Reject FC-1 port 0 and duct node grille .* Inferred join$/);
    await waiting(stages.length - 3);
    expect((await host.doc(DUCTS)).assumptions[WITHDRAWN]).toEqual(drafted.assumptions[WITHDRAWN]);
    await press(/^Undo /);
    await waiting(stages.length - 2);
    expect((await host.doc(DUCTS)).assumptions[WITHDRAWN]).toEqual(proposed.assumptions[WITHDRAWN]);
    await shoot("4-one-accepted-one-rejected");
    await press(`Accept all ${stages.length - 2} values`);
    await waiting(0);
    const reviewed = await host.doc(DUCTS);
    expect(reviewed.rules["elbow-1d-le10"].edit).toMatchObject({ value: { table: "CD3-9" } });
    expect(reviewed.rules["elbow-1d-le10"].edit.acceptedBy).toBeTruthy();
    await shoot("5-reviewed");
    await page.send("Page.reload");
    await says("SA");
    await waiting(0);
    expect(await host.doc(DUCTS)).toEqual(reviewed);
    await summary(null, "6-fans-after");

    const firstReads: string[] = [];
    page.subscribe(({ method, params }) => {
      if (method === "Fetch.requestPaused")
        firstReads.push((params as { requestId: string }).requestId);
    });
    await page.send("Fetch.enable", {
      patterns: [{ urlPattern: `*/pe/route-state/${DUCTS}\\?*` }],
    });
    await go(ducts);
    await press(/^Undo /);
    await expect
      .poll(async () => (await host.doc(DUCTS)).rules["elbow-1d-le10"].edit.acceptedBy, {
        timeout: 8_000,
      })
      .toBeUndefined();
    expect(firstReads).not.toEqual([]);
    expect(await items()).toEqual([]);
    await page.send("Fetch.disable");
    await waiting(stages.length - 2);
    const point = await host.capture();
    await go(`${ducts}&at=${point.id}`);
    await waiting(stages.length - 2);
    const held = await host.doc(DUCTS);
    expect(await input.click({ role: "button", name: "Accept Working phase" })).not.toMatchObject({
      outcome: "done",
    });
    expect(await host.doc(DUCTS)).toEqual(held);
    await shoot("7-read-only");
  } catch (error) {
    await failed?.();
    throw error;
  } finally {
    await browser.close();
    await host.close();
  }
}, 180_000);
