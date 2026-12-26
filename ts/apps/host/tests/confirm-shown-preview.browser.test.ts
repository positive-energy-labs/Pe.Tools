import { gestures, openBrowser } from "@pe/browser";
import { routeAddress } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { regionCode } from "@pe/rooms-contract/product";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { DOC_FENCE, DOC_KEY, rawHttp, SESSION_ID } from "./action-host.ts";
import { settle } from "./effect-test.ts";
import { bootFanPreview, bootNames, BOTH, HALL, KITCHEN } from "./confirm-shown-preview-world.ts";

type SecondCaller = "Pea" | "tab";
type BrowserPage = Awaited<ReturnType<Awaited<ReturnType<typeof openBrowser>>["page"]>>;

const assertBuiltWeb = () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
};

const writeOutcome = (page: BrowserPage) =>
  page.evaluate(() => {
    let node = document.querySelector('button[aria-label="Write to Revit"]')?.nextElementSibling;
    while (node && node.tagName !== "OUTPUT") node = node.nextElementSibling;
    const kind = node?.getAttribute("data-outcome");
    return kind && kind !== "advisory" && kind !== "busy"
      ? (node as HTMLElement).innerText.trim() || null
      : null;
  });

async function pressRoomsApplyAfterASecondPreview(second: SecondCaller, hallReturns: boolean) {
  assertBuiltWeb();
  const host = await bootNames(webClient);
  const run = { thread: "rooms-pea", turn: "rooms-pea-1" };
  await settle(host.runs.open(run, [], false));
  const caller =
    second === "Pea"
      ? mintContext({ kind: "pea", context: "rooms-pea", thread: run.thread, run, root: run })
      : mintContext({ kind: "human", via: "local" });
  const browser = await openBrowser({ mode: "headless" });
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Page.navigate", {
      url: host.baseUrl + routeAddress("rooms").link({ view: "plan-1" }, { target: DOC_KEY }),
    });
    const input = gestures(page);
    const press = (name: string) =>
      expect
        .poll(() => input.click({ role: "button", name }), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });

    await press("Write to Revit");
    await expect
      .poll(() => page.evaluate(() => document.body.innerText), { timeout: 8_000 })
      .toContain("Apply Write to Revit");
    const [shown] = await host.receipts("sheet.plan");

    if (hallReturns) await host.hallReturns();
    const id = randomUUID();
    const sent = await rawHttp(`${host.baseUrl}/actions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(caller),
      },
      body: JSON.stringify({
        id,
        key: "sheet.plan",
        target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
        input: { work: await host.work("rooms") },
      }),
    });
    expect(sent.status, sent.text).toBe(202);
    const previews = { shown: await host.cellsOf(shown!.id), second: await host.cellsOf(id) };

    await press("apply");
    await expect.poll(() => writeOutcome(page), { timeout: 15_000 }).not.toBeNull();
    const [applied] = await host.receipts("sheet.apply");
    const seen = {
      previews,
      said: await writeOutcome(page),
      written: host.written(),
      staged: await host.staged(),
    };
    if (seen.said?.includes("committed")) expect(applied?.previewRef).toBe(shown!.id);
    return seen;
  } finally {
    await browser.close();
    retireContext(caller);
    await host.close();
  }
}

async function pressFansApplyAfterASecondPreview(
  second: SecondCaller,
  change: "none" | "new-value" | "revit-value",
) {
  assertBuiltWeb();
  const host = await bootFanPreview(webClient);
  const browser = await openBrowser({ mode: "headless" });
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Page.navigate", {
      url: `${host.baseUrl}/fans?target=${encodeURIComponent(DOC_KEY)}`,
    });
    const input = gestures(page);
    const press = (name: string) =>
      expect
        .poll(() => input.click({ role: "button", name }), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });

    await expect
      .poll(() => page.evaluate(() => document.body.innerText), { timeout: 8_000 })
      .toContain("r1");
    await press("Write to Revit");
    await expect
      .poll(() => page.evaluate(() => document.body.innerText), { timeout: 8_000 })
      .toContain("You can put back 2 parameter values later.");
    const [shown] = await host.receipts("sheet.plan");

    if (change === "new-value") await host.changeDrop(0.25);
    if (change === "revit-value") await host.changeRevitFlow(95);
    const secondPlan =
      second === "Pea"
        ? await host.peaActs("sheet.plan", await host.workInput())
        : await host.plan();
    expect(secondPlan.state, secondPlan.error).toBe("succeeded");

    const shownWrites = await host.planWrites(shown!.id);
    const secondWrites = await host.planWrites(secondPlan.id);

    await press("apply");
    await expect.poll(() => writeOutcome(page), { timeout: 15_000 }).not.toBeNull();
    const [applied] = await host.receipts("sheet.apply");
    const cellKeys = (rows: typeof shownWrites) =>
      rows.map(({ kind, parameter }) => [kind, parameter]);
    const befores = (rows: typeof shownWrites) => rows.map(({ before }) => before);
    const afters = (rows: typeof shownWrites) => rows.map(({ after }) => after);
    const equipmentAfter = (rows: typeof shownWrites) =>
      rows.find(({ kind }) => kind === "equipment")!.after ?? "";
    const flowBefore = (rows: typeof shownWrites) =>
      rows.find(({ kind }) => kind === "equipment-flow")!.before ?? "";
    const seen = {
      sameCells: JSON.stringify(cellKeys(shownWrites)) === JSON.stringify(cellKeys(secondWrites)),
      sameBefore: JSON.stringify(befores(shownWrites)) === JSON.stringify(befores(secondWrites)),
      sameAfter: JSON.stringify(afters(shownWrites)) === JSON.stringify(afters(secondWrites)),
      equipmentAfter: {
        shown: equipmentAfter(shownWrites),
        second: equipmentAfter(secondWrites),
      },
      flowBefore: {
        shown: flowBefore(shownWrites),
        second: flowBefore(secondWrites),
      },
      said: await writeOutcome(page),
      held: { ...host.held },
    };
    if (seen.said?.includes("committed")) expect(applied?.previewRef).toBe(shown!.id);
    return seen;
  } finally {
    await browser.close();
    await host.close();
  }
}

test.for(["Pea", "tab"] as const)(
  "apply writes the preview the person sees on Rooms when %s previewed the same content since",
  { timeout: 120_000 },
  async (second) => {
    expect(await pressRoomsApplyAfterASecondPreview(second, false)).toEqual({
      previews: { shown: [KITCHEN], second: [KITCHEN] },
      said: expect.stringMatching(/1 refused.*1 committed|1 committed.*1 refused/),
      written: [[KITCHEN]],
      staged: [regionCode(HALL)],
    });
  },
);

test.for(["Pea", "tab"] as const)(
  "apply refuses when Revit changed after the preview the person sees, though %s previewed the same Work since",
  { timeout: 120_000 },
  async (second) => {
    expect(await pressRoomsApplyAfterASecondPreview(second, true)).toEqual({
      previews: { shown: [KITCHEN], second: [KITCHEN, HALL] },
      said: expect.stringContaining("Plan changed"),
      written: [],
      staged: BOTH,
    });
  },
);

test.for(["Pea", "tab"] as const)(
  "apply writes the preview the person sees on Fans when %s previewed the same content since",
  { timeout: 120_000 },
  async (second) => {
    const seen = await pressFansApplyAfterASecondPreview(second, "none");
    expect(seen).toMatchObject({
      sameCells: true,
      sameBefore: true,
      sameAfter: true,
      said: expect.stringContaining("1 committed"),
    });
    expect(seen.held["equipment-flow"]).toBe(120);
    expect(seen.held.equipment).toBe(Number.parseFloat(seen.equipmentAfter.shown));
  },
);

test.for(["Pea", "tab"] as const)(
  "apply refuses when a newer preview by %s would write a different new value",
  { timeout: 120_000 },
  async (second) => {
    const seen = await pressFansApplyAfterASecondPreview(second, "new-value");
    expect(seen.equipmentAfter.second).not.toBe(seen.equipmentAfter.shown);
    expect(seen).toMatchObject({
      sameCells: true,
      sameBefore: true,
      sameAfter: false,
      said: expect.stringContaining("Plan changed"),
      held: { equipment: 0.1, "equipment-flow": 80 },
    });
  },
);

test.for(["Pea", "tab"] as const)(
  "apply refuses when Revit's current value changed after the preview the person sees, though %s previewed the same cells and new values since",
  { timeout: 120_000 },
  async (second) => {
    const seen = await pressFansApplyAfterASecondPreview(second, "revit-value");
    expect(seen).toMatchObject({
      sameCells: true,
      sameBefore: false,
      sameAfter: true,
      flowBefore: { shown: "80 CFM", second: "95 CFM" },
      said: expect.stringContaining("Plan changed"),
      held: { equipment: 0.1, "equipment-flow": 95 },
    });
  },
);
