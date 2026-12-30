import { gestures, openBrowser } from "@pe/browser";
import { feedDep } from "@pe/host-contracts/agent";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { FactClock } from "@pe/host-core";
import { Context } from "effect";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { lastPersonState, sawPerson } from "../src/last-person.ts";
import { reconcilePackageChanges } from "../src/pod-index.ts";
import { podApplyExample } from "@pe/product-catalog/skills";
import { bootHost, DOC_KEY } from "./action-host.ts";
import { hydronicWorld, pipeId, PROJECT, SECOND } from "./hydronic-world.ts";
import { settle } from "./effect-test.ts";

const shots = process.env.PE_HYDRONIC_SHOTS ?? join(tmpdir(), "pe-hydronic");
const SIZING = "hydronic.pipe-sizing";
const DEMAND = "hydronic.pipe-demand";
const example = resolve(import.meta.dirname, "../../../../examples/pods/hydronic");
const reader = {
  schemaVersion: 2,
  id: "sizing-reader",
  name: "Sizing reader",
  version: "1.0.0",
  entrypoints: [],
  cells: {
    note: {
      home: "work",
      per: "subject",
      record: true,
      domain: { kind: "text", shape: { type: "string" } },
    },
  },
  readings: { consumes: [SIZING] },
};

async function hydronic(options: {
  pipes: number;
  members?: number;
  firm?: { maxVelocity?: number; maxFriction?: number };
}) {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-hydronic-"));
  const pods = join(isolatedRoot, "user-home", "Pods");
  cpSync(example, join(pods, "hydronic"), { recursive: true });
  mkdirSync(join(pods, "sizing-reader", "pages", "reader"), { recursive: true });
  writeFileSync(join(pods, "sizing-reader", "pod.json"), JSON.stringify(reader));
  writeFileSync(
    join(pods, "sizing-reader", "pages", "reader", "index.html"),
    `<!doctype html><meta charset="utf-8"><title>Reader</title><script src="/pages/pe.js"></script><p>reader</p>`,
  );
  mkdirSync(join(isolatedRoot, "shared-drive", PROJECT.folder), { recursive: true });
  const firm = join(isolatedRoot, "shared-drive", "Software", "Pe.Tools", "Settings");
  mkdirSync(firm, { recursive: true });
  writeFileSync(
    join(firm, "hydronic.json"),
    JSON.stringify(options.firm ?? { maxVelocity: 1.5, maxFriction: 500 }),
  );
  const world = hydronicWorld(options);
  const boot = async () => {
    const host = await bootHost({
      isolatedRoot,
      webRoot: webClient,
      asksProjectHome: true,
      secondModel: SECOND,
      exchange: world.exchange,
    });
    await expect
      .poll(
        async () =>
          (await settle(host.fleet.roster)).documents.find(({ act }) => act.key === DOC_KEY)
            ?.projectHome,
      )
      .toBe(PROJECT.folder);
    return host;
  };
  const at = { host: await boot() };
  sawPerson(
    lastPersonState({
      ...resolveDesktopHostConfig(),
      stateTree: () => stateTree(at.host.stateDir),
    }),
    "ana@firm",
  );
  const browser = await openBrowser({ mode: "headless" });
  const page = await browser.page();
  await page.send("Page.enable");
  const size = (width: number) =>
    page.send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  await size(1600);
  const input = gestures(page);
  const inFrame = async <T = any>(on: typeof page, run: string) =>
    JSON.parse(
      await on.evaluate(
        async (body) =>
          JSON.stringify(
            (await new Function("win", "doc", `return (async () => ${body})()`)(
              document.querySelector("iframe")?.contentWindow,
              document.querySelector("iframe")?.contentDocument,
            )) ?? null,
          ),
        run,
      ),
    ) as T;
  const inPage = <T = any>(run: string) => inFrame<T>(page, run);
  const go = (slug: string, target: string) =>
    page.send("Page.navigate", {
      url: `${at.host.baseUrl}/pages/${slug}/?target=${encodeURIComponent(target)}`,
    });
  const text = () => inPage<string>(`doc?.body?.innerText ?? ""`);
  const press = async (label: string, nth = 0) => {
    await expect
      .poll(() =>
        inPage(`(() => {
          const button = [...doc.querySelectorAll("button")].filter((b) => b.textContent.trim() === ${JSON.stringify(label)})[${nth}];
          if (!button || button.disabled || button.getAttribute("aria-disabled") === "true") return "unavailable";
          button.scrollIntoView({ block: "center" });
          button.focus();
          return doc.activeElement === button ? "ready" : "no focus";
        })()`),
      )
      .toBe("ready");
    await input.press("Enter");
  };
  const focus = (selector: string) =>
    expect
      .poll(() =>
        inPage(
          `(() => { const el = doc.querySelector(${JSON.stringify(selector)}); if (!el || el.disabled) return false; el.scrollIntoView({ block: "center" }); el.focus(); el.select?.(); return doc.activeElement === el; })()`,
        ),
      )
      .toBe(true);
  const type = async (selector: string, keys: string) => {
    await focus(selector);
    for (const key of keys) await input.press(key);
  };
  const LIMIT = (nth: number) => `article > div:nth-of-type(${nth}) input`;
  const REASON = "article > label input";
  const diameterOf = (pipe: number) => `select[aria-label="Diameter for Pipe Types ${101 + pipe}"]`;
  const valueOf = (selector: string) =>
    inPage<string>(`doc?.querySelector(${JSON.stringify(selector)})?.value ?? null`);
  const choose = async (pipe: number, mm: string) => {
    await focus(diameterOf(pipe));
    await input.press("Home");
    const steps = await inPage<number>(
      `[...doc.querySelector(${JSON.stringify(diameterOf(pipe))}).options].findIndex((o) => o.value === "${mm}")`,
    );
    for (let step = 0; step < steps; step++) await input.press("ArrowDown");
    await expect.poll(() => valueOf(diameterOf(pipe))).toBe(mm);
  };
  const open = async (target: string = DOC_KEY) => {
    await go("hydronic--sizing", target);
    await expect.poll(text).toContain("Pump head");
  };
  const grid = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[aria-label="Pod values"] [role="row"]')].map((row) =>
        [...row.querySelectorAll<HTMLElement>('[role="gridcell"],[role="columnheader"]')].map(
          (cell) => cell.innerText.trim(),
        ),
      ),
    );
  return {
    world,
    at,
    boot,
    isolatedRoot,
    browser,
    page,
    size,
    input,
    inPage,
    inFrame,
    go,
    text,
    press,
    focus,
    type,
    choose,
    valueOf,
    open,
    grid,
    LIMIT,
    REASON,
    diameterOf,
    scripts: () => world.calls.filter(({ key }) => key === "scripting.execute"),
    reads: () => world.calls.filter(({ key }) => key.startsWith("mep.")).length,
    close: async () => {
      await browser.close();
      await at.host.close();
    },
  };
}

test("Chromium: Hydronic keeps limits and diameters, records one, shares its result and applies once to the model it read", async () => {
  const pod = await hydronic({ pipes: 3, members: 17_000 });
  const { world, at, browser, input, text, press, type, choose, valueOf, open, grid, scripts } =
    pod;
  const decisions = join(
    pod.isolatedRoot,
    "shared-drive",
    PROJECT.folder,
    "Pe.Tools/.pe/decisions",
    PROJECT.set,
  );
  const files = () => (existsSync(decisions) ? readdirSync(decisions) : []);
  const consume = () => pod.inPage(`win.pe.consume("${SIZING}")`);
  try {
    await open();
    await expect.poll(grid).toHaveLength(4);
    await expect
      .poll(async () => (await grid())[1]?.slice(0, 4))
      .toEqual(["Pipe Types 101", "25", "25", "Too small"]);
    await expect.poll(async () => (await grid())[1]?.[7]).toBe("40");

    expect(await valueOf(pod.LIMIT(2))).toBe("500");
    expect(await text()).toContain("From the firm setting");
    await type(pod.LIMIT(1), "2.5");
    await input.press("Enter");
    await expect.poll(text).toContain("From your edit, not yet saved in Settings");
    await type(pod.LIMIT(1), "fast");
    await input.press("Enter");
    await expect.poll(text).toContain("is not a plain number");
    expect(await valueOf(pod.LIMIT(1))).toBe("fast");
    await type(pod.LIMIT(1), "2.5");
    await input.press("Tab");
    await expect.poll(text).not.toContain("is not a plain number");
    await type(pod.LIMIT(2), "3000");
    await input.press("Enter");
    await expect.poll(async () => (await grid())[1]?.[3]).toBe("OK");
    await expect.poll(text).toContain("Pa of pipe friction");

    await choose(0, "40");
    await expect
      .poll(async () => (await grid())[1]?.slice(2, 4))
      .toEqual(["40", "Larger than needed"]);

    const CHOSEN = `[aria-label="Pod values"] [role="row"]:has([role="gridcell"]) [role="gridcell"][aria-colindex="9"]`;
    await expect.poll(() => input.click(CHOSEN)).toMatchObject({ outcome: "done" });
    await input.press("5");
    await input.press("0");
    await input.press("Enter");
    await expect.poll(() => valueOf(pod.diameterOf(0))).toBe("50");
    await choose(0, "40");
    await expect
      .poll(async () => (await grid())[1]?.slice(2, 4))
      .toEqual(["40", "Larger than needed"]);
    expect(await text()).not.toContain("The model has changed since");
    await input.shot(join(shots, "1-chosen-1600.png"));

    expect(await text()).toContain("Larger than needed, not applied yet");
    expect(files()).toEqual([]);
    await press("Record", 0);
    await expect.poll(text).toContain("Write a reason first");
    await type(pod.REASON, "Room for the next phase");
    await press("Record", 0);
    await expect.poll(text).toContain("40 mm by ana@firm: Room for the next phase");
    expect(files()).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(decisions, files()[0]!), "utf8"))).toMatchObject({
      kind: "value",
      key: { product: "hydronic", cell: "chosen", subject: `UniqueId:${pipeId(0)}` },
      label: "Chosen diameter",
      value: 40,
      unit: "mm",
      why: "Room for the next phase",
      recordedBy: "ana@firm",
    });

    await choose(1, "15");
    await press("Undo my last change");
    await expect.poll(() => valueOf(pod.diameterOf(1))).toBe("");
    expect(await valueOf(pod.diameterOf(0))).toBe("40");

    await pod.go("hydronic--sizing", SECOND.key);
    await expect.poll(text).toContain("0 of 3 pipes");
    expect(await valueOf(pod.diameterOf(0))).toBe("");
    expect(await text()).not.toContain("ana@firm");
    expect(await text()).toContain("This model has no project folder yet");

    await pod.go("sizing-reader--reader", DOC_KEY);
    await expect.poll(async () => (await consume().catch(() => null))?.ok).toBe(true);
    expect(await consume()).toMatchObject({
      rows: [
        {
          element: pipeId(0),
          label: "Pipe Types 101",
          values: {
            current: { value: 25, unit: "mm" },
            sized: { value: 40, unit: "mm" },
            result: { value: "Larger than needed" },
          },
        },
        {},
        {},
      ],
    });
    expect(await consume()).not.toHaveProperty("modelChanged");
    await at.host.emitDocumentChanged(2);
    await expect.poll(async () => (await consume()).modelChanged).toBe(true);
    await at.host.close();
    at.host = await pod.boot();
    await pod.go("sizing-reader--reader", DOC_KEY);
    await expect
      .poll(async () => (await consume().catch(() => null))?.reason)
      .toContain("has not published");

    await open();
    await expect.poll(() => valueOf(pod.LIMIT(1))).toBe("2.5");
    expect(await valueOf(pod.diameterOf(0))).toBe("40");
    expect(await text()).toContain("40 mm by ana@firm");

    const model = world.models.get(DOC_KEY)!;
    model.flow = 1.2;
    await at.host.emitDocumentChanged(2);
    await expect.poll(text).toContain("The model has changed since");
    await press("Apply chosen diameters");
    await expect.poll(text).toContain("Nothing was applied. The model changed after");
    expect(scripts()).toHaveLength(0);
    await at.host.reopenDocument("open-hydronic-2", 2, 3);
    await press("Apply chosen diameters");
    await expect.poll(text).toContain("Nothing was applied. The model changed after");
    expect(scripts()).toHaveLength(0);

    world.refuseScript = "The diameter changed after it was read: Pipe Types 101";
    await press("Apply chosen diameters");
    await expect
      .poll(text)
      .toContain("not confirmed. The diameter changed after it was read: Pipe Types 101. Check");
    expect(scripts()).toHaveLength(1);
    world.refuseScript = null;
    await press("Apply chosen diameters");
    await expect.poll(text).toContain("Applied to the model: 1 diameter.");
    expect(scripts()).toHaveLength(2);
    expect(scripts()[1]!.input).toMatchObject({
      sourcePath: "pages/sizing/Heal.cs",
      input: { edits: [{ uniqueId: pipeId(0), expected: 25, diameter: 40 }] },
    });
    expect(model.diameters.get(0)).toBe(40);
    await expect.poll(async () => (await grid())[1]?.[1]).toBe("40");
    expect(await text()).toContain("Hydronic Supply 1 was read");
    expect(await valueOf(pod.diameterOf(0))).toBe("40");
    expect(await text()).not.toContain("not applied yet");
    expect(
      await pod.inPage(
        `[...doc.querySelectorAll("button")].find((b) => b.textContent.trim() === "Apply chosen diameters").getAttribute("aria-disabled")`,
      ),
    ).toBe("true");
    await input.shot(join(shots, "2-applied-1600.png"));

    const other = await browser.page();
    await other.send("Page.enable");
    await other.send("Page.navigate", {
      url: `${at.host.baseUrl}/pages/sizing-reader--reader/?target=${encodeURIComponent(DOC_KEY)}`,
    });
    const consumed = async () =>
      JSON.parse(
        await other.evaluate(
          async (name) =>
            JSON.stringify(
              (await (document.querySelector("iframe")?.contentWindow as any)?.pe?.consume(name)) ??
                null,
            ),
          SIZING,
        ),
      );
    await expect
      .poll(async () => (await consumed())?.rows?.[0].values.current)
      .toEqual({ value: 40, unit: "mm" });
    await choose(0, "32");
    await expect.poll(async () => (await consumed()).rows[0].values.sized.value).toBe(32);
    world.failReadsAfterScript = 1;
    await press("Apply chosen diameters");
    await expect.poll(text).toContain("That was before Apply, so these numbers are old");
    expect(model.diameters.get(0)).toBe(32);
    await type(pod.LIMIT(1), "2.6");
    await input.press("Enter");
    await expect
      .poll(() => pod.inPage(`(await win.pe.cells()).get("maxVelocity").staged[0].value`))
      .toBe(2.6);
    await new Promise((done) => setTimeout(done, 500));
    expect(await consumed()).toMatchObject({
      ok: false,
      reason: expect.stringContaining("withdrew"),
    });
    await press("Read system");
    await expect
      .poll(async () => (await consumed()).rows?.[0].values.current)
      .toEqual({ value: 32, unit: "mm" });
    expect(await consumed()).not.toHaveProperty("modelChanged");
    expect(await text()).not.toContain("before Apply");

    const before = pod.reads();
    await pod.focus('select[aria-label="Piping system"]');
    await input.press("ArrowDown");
    await expect
      .poll(text)
      .toContain("Hydronic Return 1 was not read, so nothing new is sized: More than 16384");
    expect(await text()).toContain("Hydronic Supply 1 was read");
    expect(await valueOf('select[aria-label="Piping system"]')).toBe("system-1");
    expect(pod.reads()).toBe(before + 2);
    expect(await grid()).toHaveLength(4);
    await input.shot(join(shots, "3-too-large-1600.png"));

    await pod.size(620);
    await expect.poll(grid).toHaveLength(4);
    await input.shot(join(shots, "4-narrow-620.png"));
  } finally {
    await pod.close();
  }
}, 180_000);

test("Chromium: Hydronic sizes nothing and names the missing limit until both are set", async () => {
  const pod = await hydronic({ pipes: 2, firm: {} });
  const { input, inPage, text, type } = pod;
  const NO_VELOCITY = "Max velocity is not set. An engineer sets it in Settings.";
  const NO_FRICTION = "Max friction is not set. An engineer sets it in Settings.";
  const NOTHING = "No pipe is sized until both limits are set.";
  const shared = () =>
    inPage<{ ok: boolean }[]>(
      `Promise.all([win.pe.consume("${SIZING}"), win.pe.consume("${DEMAND}")])`,
    );
  const sizesNothing = async () => {
    await expect.poll(text).toContain(NOTHING);
    expect(await text()).not.toContain("Pump head");
    expect(await inPage(`doc.querySelectorAll("table").length`)).toBe(0);
    await expect.poll(async () => (await shared()).map(({ ok }) => ok)).toEqual([false, false]);
  };
  const clear = async (selector: string) => {
    await pod.focus(selector);
    await input.press("Backspace");
    await input.press("Enter");
  };
  try {
    await pod.go("hydronic--sizing", DOC_KEY);
    await expect.poll(text, { timeout: 20_000 }).toContain("Hydronic Supply 1 was read");
    await sizesNothing();
    expect(await text()).toContain(NO_VELOCITY);
    expect(await text()).toContain(NO_FRICTION);
    expect(await pod.valueOf(pod.LIMIT(1))).toBe("");
    expect(await pod.valueOf(pod.LIMIT(2))).toBe("");
    await input.shot(join(shots, "8-no-limits-1600.png"));

    await type(pod.LIMIT(2), "500");
    await input.press("Enter");
    await expect.poll(text).not.toContain(NO_FRICTION);
    expect(await text()).toContain(NO_VELOCITY);
    await sizesNothing();

    await type(pod.LIMIT(1), "1.5");
    await input.press("Enter");
    await expect.poll(text).toContain("Pump head");
    expect(await text()).not.toContain(NOTHING);
    await expect.poll(async () => (await shared()).map(({ ok }) => ok)).toEqual([true, true]);
    expect(await inPage(`doc.querySelector("tbody tr").cells[2].textContent`)).toBe("40");

    await clear(pod.LIMIT(2));
    await expect.poll(text).toContain(NO_FRICTION);
    expect(await text()).not.toContain(NO_VELOCITY);
    await sizesNothing();
    await input.shot(join(shots, "9-one-limit-1600.png"));
  } finally {
    await pod.close();
  }
}, 60_000);

test("Chromium: a recorded value keeps the rows it was based on and asks for review when they change, without a reload", async () => {
  const pod = await hydronic({ pipes: 2 });
  const { at, world, inPage, inFrame, text, press } = pod;
  const colleague = await openBrowser({ mode: "headless" });
  const decisions = join(
    pod.isolatedRoot,
    "shared-drive",
    PROJECT.folder,
    "Pe.Tools/.pe/decisions",
    PROJECT.set,
  );
  const files = () =>
    existsSync(decisions)
      ? readdirSync(decisions).map((name) =>
          JSON.parse(readFileSync(join(decisions, name), "utf8")),
        )
      : [];
  const subject = (pipe: number) => `UniqueId:${pipeId(pipe)}`;
  try {
    await pod.open();
    await inPage(`{ win.sameOpening = true; }`);
    await pod.choose(0, "40");
    await pod.type(pod.REASON, "Next phase");
    await press("Record", 0);
    await expect.poll(text).toContain("40 mm by ana@firm: Next phase");
    await expect.poll(text).toContain("Recorded 40 mm for Pipe Types 101.");
    expect(files()).toHaveLength(1);
    expect(files()[0].basis).toEqual({
      inputs: [
        {
          reading: DEMAND,
          subject: subject(0),
          values: { flow: { value: 1, unit: "L/s" }, proposed: { value: 40, unit: "mm" } },
        },
      ],
      covers: [subject(0)],
      calc: "hydronic.chosen",
    });
    const reviews = () =>
      inPage(
        `Object.fromEntries((await (await win.pe.cells()).recorded("chosen")).values.map((v) => [v.element, v.review]))`,
      );
    expect(await reviews()).toEqual({ [pipeId(0)]: { state: "unchanged" } });
    expect(await text()).not.toMatch(/Needs review|Can't check|Not checked/);

    await pod.choose(1, "50");
    await expect.poll(async () => (await pod.grid())[2]?.[2]).toBe("50");
    await inPage(
      `{ const cells = await win.pe.cells(); await cells.recorded("chosen"); win.plain = await cells.record("chosen", "${pipeId(1)}", "By eye"); }`,
    );
    expect(await inPage("win.plain")).toEqual({ ok: true });
    expect(files()).toHaveLength(2);
    expect(files().find(({ why }) => why === "By eye")).toMatchObject({ value: 50 });
    expect(files().find(({ why }) => why === "By eye")).not.toHaveProperty("basis");
    expect(await reviews()).toEqual({
      [pipeId(0)]: { state: "unchanged" },
      [pipeId(1)]: null,
    });

    const tab = await colleague.page();
    await tab.send("Page.enable");
    await tab.send("Page.navigate", {
      url: `${at.host.baseUrl}/pages/sizing-reader--reader/?target=${encodeURIComponent(DOC_KEY)}`,
    });
    const other = <T = any>(run: string) => inFrame<T>(tab, run);
    await expect
      .poll(() => other(`(await win.pe?.consume("${SIZING}"))?.ok`).catch(() => null))
      .toBe(true);
    await other(`{
      win.cells = await win.pe.cells();
      await win.cells.recorded("note");
      await win.cells.set("note", "Checked", "${pipeId(0)}");
      win.row = (await win.pe.consume("${SIZING}")).rows[0];
      win.heard = 0;
      win.pe.followReading("${SIZING}", () => { win.heard++; });
    }`);
    const record = (options: string) =>
      other(`win.cells.record("note", "${pipeId(0)}", ${options})`);
    for (const from of [
      "{ ...win.row }",
      "[win.row, undefined]",
      `{ element: "${pipeId(0)}", label: "Pipe", values: {} }`,
    ])
      expect(await record(`{ from: ${from} }`)).toEqual({
        ok: false,
        error: expect.stringContaining("the row objects pe.consume answered"),
      });
    expect(files()).toHaveLength(2);
    await other(`{ win.row.values.sized.value = 999; }`);
    expect(await record(`{ why: "Fits", from: win.row, calc: "reader@1" }`)).toEqual({ ok: true });
    expect(files().find(({ key }) => key.product === "sizing-reader").basis).toMatchObject({
      inputs: [{ reading: SIZING, subject: subject(0), values: { sized: { value: 40 } } }],
      covers: [subject(0)],
      calc: "reader@1",
    });
    const note = () =>
      other(`(await win.cells.recorded("note")).values.map(({ review }) => review)[0]`);
    expect(await note()).toEqual({ state: "unchanged" });
    const heard = await other<number>("win.heard");
    await pod.choose(0, "32");
    await expect.poll(() => other("win.heard")).toBeGreaterThan(heard);
    await expect.poll(note).toMatchObject({
      state: "changed",
      changes: expect.arrayContaining([
        {
          label: "Pipe Types 101",
          field: "Sized at",
          recorded: { value: 40, unit: "mm" },
          current: { value: 32, unit: "mm" },
        },
      ]),
    });
    expect((await reviews())[pipeId(0)]).toEqual({ state: "unchanged" });
    await expect.poll(async () => (await pod.grid())[1]?.[2]).toBe("32");

    world.models.get(DOC_KEY)!.flow = 3;
    await at.host.emitDocumentChanged(2);
    await expect
      .poll(text)
      .toContain(`Can't check if this needs review: the model changed after ${DEMAND} was read.`);
    await pod.input.shot(join(shots, "5-cant-check-1600.png"));
    await press("Read system");
    await expect.poll(text).toContain("Needs review: Flow was 1 L/s, now 3 L/s; Smallest that");
    expect((await reviews())[pipeId(0)]).toMatchObject({ state: "changed" });
    expect((await reviews())[pipeId(1)]).toBeNull();
    expect(await inPage("win.sameOpening")).toBe(true);
    await pod.input.shot(join(shots, "6-needs-review-1600.png"));
    await pod.size(620);
    await pod.input.shot(join(shots, "7-needs-review-620.png"));

    writeFileSync(
      join(pod.isolatedRoot, "user-home", "Pods", "sizing-reader", "pod.json"),
      JSON.stringify({ ...reader, readings: { consumes: [] } }),
    );
    await reconcilePackageChanges();
    await expect.poll(note).toEqual({
      state: "cant-check",
      reason: `pod.json of 'sizing-reader' does not declare that it consumes '${SIZING}'.`,
    });
    await inPage(`win.pe.withdraw("${DEMAND}")`);
    await expect
      .poll(async () => (await reviews())[pipeId(0)])
      .toMatchObject({ state: "cant-check", reason: expect.stringContaining("withdrew") });
  } finally {
    await colleague.close();
    await pod.close();
  }
}, 120_000);

test("Chromium: a Page gets its cells and is told of every save while the model keeps changing under its reads", async () => {
  const pod = await hydronic({ pipes: 3 });
  const { at, page, inPage, text } = pod;
  const facts = Context.get(at.host.services, FactClock);
  const settingsReads = new Set<string>();
  let refused = 0;
  page.subscribe(({ method, params }) => {
    const { requestId, request, response } = params as any;
    if (method === "Network.requestWillBeSent" && request.postData?.includes("settings.machine"))
      settingsReads.add(requestId);
    if (method === "Network.responseReceived" && settingsReads.has(requestId))
      refused += Number(response.status === 409);
  });
  let changing: ReturnType<typeof setInterval> | undefined;
  const change = () => {
    refused = 0;
    changing = setInterval(() => facts.commitSync(feedDep.document(DOC_KEY)), 1);
  };
  try {
    await page.send("Network.enable");
    change();
    await pod.go("hydronic--sizing", DOC_KEY);
    await expect.poll(() => refused).toBeGreaterThan(0);
    clearInterval(changing);
    await expect.poll(text).toContain("From the firm setting");

    change();
    await inPage(`{ win.pe.cells().then((cells) => { win.mine = cells; }); }`);
    await expect.poll(() => refused).toBeGreaterThan(0);
    clearInterval(changing);
    await expect.poll(() => inPage(`!!win.mine`)).toBe(true);

    change();
    for (const mm of [32, 40, 50])
      expect(
        await inPage(
          `({ answer: await win.mine.set("chosen", ${mm}, "${pipeId(0)}"), shown: win.mine.get("chosen", "${pipeId(0)}") })`,
        ),
      ).toEqual({
        answer: { ok: true, kept: [expect.stringContaining("Kept on this computer")] },
        shown: { value: mm, by: "human" },
      });
    expect(await inPage(`win.mine.undo()`)).toMatchObject({ ok: true });
    expect(await inPage(`win.mine.get("chosen", "${pipeId(0)}").value`)).toBe(40);
    await expect.poll(() => refused).toBeGreaterThan(0);
  } finally {
    clearInterval(changing);
    await pod.close();
  }
}, 120_000);

test("Chromium: typing in Hydronic keeps every key and redraws nothing on a large system, and a model edit starts no read", async () => {
  const pod = await hydronic({ pipes: 4000 });
  const { at, input, page, text, open, valueOf } = pod;
  const scriptTime = async () => {
    const { metrics } = await page.send("Performance.getMetrics");
    return metrics.find(({ name }) => name === "ScriptDuration")!.value;
  };
  try {
    await page.send("Performance.enable", { timeDomain: "threadTicks" });
    const start = await scriptTime();
    const opened = Date.now();
    await open();
    const waited = Date.now() - opened;
    await expect
      .poll(() => pod.inPage<boolean>(`(await win.pe.consume("${SIZING}")).ok`).catch(() => false))
      .toBe(true);
    await pod.focus(pod.REASON);
    const before = await scriptTime();
    for (const key of "Pressure drop, level 2") await input.press(key);
    const typing = (await scriptTime()) - before;
    const initial = before - start;
    const ratio = typing / initial;
    await input.press("ArrowLeft");
    await input.press("ArrowLeft");
    await input.press("X");
    expect(await valueOf(pod.REASON)).toBe("Pressure drop, levelX 2");
    console.log(
      `4000 pipes: open ${waited} ms, 22 keys used ${ratio.toFixed(3)}x open script (${(typing * 1000).toFixed(1)} ms vs ${(initial * 1000).toFixed(1)} ms)`,
    );
    expect(ratio).toBeLessThan(0.5);
    const reads = pod.reads();
    for (let revision = 2; revision < 8; revision++) await at.host.emitDocumentChanged(revision);
    await expect.poll(text).toContain("The model has changed since");
    await new Promise((done) => setTimeout(done, 1500));
    expect(pod.reads()).toBe(reads);
  } finally {
    await pod.close();
  }
}, 60_000);

test("Chromium: the documented way to change a model refuses after an edit, applies once and shares nothing until it has read again", async () => {
  const pod = await hydronic({ pipes: 2 });
  const { world, inPage, open, scripts } = pod;
  try {
    await open();
    const code = podApplyExample
      .replace("<pod id>.<name>", SIZING)
      .replace("src/Apply.cs", "pages/sizing/Heal.cs");
    await inPage(`{
      win.said = []; win.sent = 0;
      Object.assign(win, new win.Function("pe", "says", ${JSON.stringify(
        `${code}
        const publish = async () => { if (current) window.sent++; };
        return { read, apply, publish };`,
      )})(win.pe, (text) => win.said.push(text)));
    }`);
    const request = JSON.stringify({ domain: "piping", systemUniqueId: "system-1" });
    const edits = JSON.stringify([{ uniqueId: pipeId(0), expected: 25, diameter: 40 }]);
    expect(await inPage(`win.read(${request})`)).toBe(true);
    world.models.get(DOC_KEY)!.flow = 1.2;
    await inPage(`win.apply(${request}, ${edits})`);
    expect(await inPage("win.said")).toEqual([
      "Nothing was applied. The model changed. Check the new reading, then apply again.",
    ]);
    expect(scripts()).toHaveLength(0);
    world.failReadsAfterScript = 1;
    await inPage(`win.apply(${request}, ${edits})`);
    expect(scripts()).toHaveLength(1);
    const sent = await inPage("win.sent");
    await inPage("win.publish()");
    expect(await inPage("win.sent")).toBe(sent);
    expect(await inPage(`win.pe.consume("${SIZING}")`)).toMatchObject({ ok: false });
    expect(await inPage(`win.read(${request})`)).toBe(true);
    expect(await inPage("win.sent")).toBe(sent + 1);
    world.refuseScript = "The diameter changed after it was read";
    await inPage(`win.apply(${request}, ${edits})`);
    expect(await inPage("win.said.at(-1)")).toMatch(
      /^Not confirmed: .*The diameter changed after it was read$/,
    );
    expect(scripts()).toHaveLength(2);
  } finally {
    await pod.close();
  }
}, 60_000);
