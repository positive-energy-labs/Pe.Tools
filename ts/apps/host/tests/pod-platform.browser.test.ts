import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { gestures, openBrowser } from "@pe/browser";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { sharedPeDb } from "@pe/host-internal/sqlite";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { podExample } from "@pe/product-catalog/skills";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { lastPersonState, sawPerson } from "../src/last-person.ts";
import { bootHost, DOC_KEY, jsonReply } from "./action-host.ts";
import { reconcilePackageChanges } from "../src/pod-index.ts";
import { settle } from "./effect-test.ts";
import { typeOverUnansweredSave } from "./unanswered-save.ts";

const shots = process.env.PE_POD_PLATFORM_SHOTS ?? join(tmpdir(), "pe-pod-platform");
const FOLDER = "Projects/clinic";
const SET = "a".repeat(32);
const P1 = "aaaaaaaa-1111-2222-3333-444444444444-0000a001";
const P2 = "bbbbbbbb-1111-2222-3333-444444444444-0000b002";
const PIPES = "pipe-sizes.pipes";
const SEEN = "pipe-reader.seen";
const reader = {
  schemaVersion: 2,
  id: "pipe-reader",
  name: "Pipe reader",
  version: "1.0.0",
  entrypoints: [],
  cells: {
    note: { home: "work", per: "subject", domain: { kind: "text", shape: { type: "string" } } },
  },
  readings: { publishes: { [SEEN]: { fields: { count: {} } } }, consumes: [PIPES] },
};
const readerPage = `<!doctype html><meta charset="utf-8"><title>Pipe reader</title><script src="/pages/pe.js"></script><p id="app">reader</p>`;
const fact = (value: unknown) => ({ state: "Value", value });
const member = (uniqueId: string, name: string, flow: number) => ({
  uniqueId,
  name,
  kind: "curve",
  flowCubicFeetPerSecond: fact(flow),
});

test("Chromium: the documented Pod publishes, records and shows its grid, another Pod reads it by name and hears each change", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-pod-platform-"));
  const pods = join(isolatedRoot, "user-home", "Pods");
  const write = (path: string, text: string) => {
    mkdirSync(join(pods, path, ".."), { recursive: true });
    writeFileSync(join(pods, path), text);
  };
  write("pipe-sizes/pod.json", podExample.manifest);
  write("pipe-sizes/pages/sizes/index.html", podExample.page);
  write("pipe-reader/pod.json", JSON.stringify(reader));
  write("pipe-reader/pages/reader/index.html", readerPage);
  mkdirSync(join(isolatedRoot, "shared-drive", FOLDER), { recursive: true });
  let unread = false;
  let scriptLeavesModelAt = 0;
  let elements = [member(P1, "Pipe 1", 0.05), member(P2, "Pipe 2", 0.1)];
  const boot = async () => {
    const booted = await bootHost({
      isolatedRoot,
      webRoot: webClient,
      asksProjectHome: true,
      exchange: (_session, sent) => {
        const { requestId = randomUUID(), key, target } = JSON.parse(sent.body || "{}");
        const answers: Record<string, unknown> = {
          "host.ops.catalog": { hostContractVersion: HOST_CONTRACT_VERSION, keys: [] },
          "project.home.get": {
            ...revitAnswers.bound,
            path: FOLDER,
            set: SET,
          },
          "revit.context.summary": { title: "Hospital.rvt" },
          "mep.system.members": {
            systems: [{ uniqueId: "system-1", name: "Hydronic Supply 1", domain: "piping" }],
            elements,
          },
          "scripting.execute": {
            status: "Succeeded",
            output: "",
            diagnostics: [],
            data: 1,
            changes: {
              after: {
                basis: { ...target, source: DOC_KEY, revision: scriptLeavesModelAt },
                versionGuid: randomUUID(),
                saveNumber: 1,
              },
            },
          },
        };
        if (!(key in answers) || (unread && key === "mep.system.members"))
          return jsonReply(
            { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
            409,
          );
        return jsonReply({ requestId, key, verdict: "ok", ranOn: target, result: answers[key] });
      },
    });
    await expect
      .poll(async () => (await settle(booted.fleet.roster)).documents[0]?.projectHome)
      .toBe(FOLDER);
    return booted;
  };
  let host = await boot();
  const sawAs = (person: string) =>
    sawPerson(
      lastPersonState({
        ...resolveDesktopHostConfig(),
        stateTree: () => stateTree(host.stateDir),
      }),
      person,
    );
  sawAs("ana@firm");
  const decisions = join(isolatedRoot, "shared-drive", FOLDER, "Pe.Tools", ".pe", "decisions", SET);
  const files = () => (existsSync(decisions) ? readdirSync(decisions) : []);
  const browser = await openBrowser({ mode: "headless" });
  const colleague = await openBrowser({ mode: "headless" });
  try {
    const page = await browser.page();
    const other = await colleague.page();
    const size = (on: typeof page, width: number, height: number) =>
      on.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    for (const on of [page, other]) {
      await on.send("Page.enable");
      await size(on, 1600, 900);
    }
    const input = gestures(page);
    const inFrame = async <T = unknown>(on: typeof page, run: string) =>
      JSON.parse(
        await on.evaluate(
          async (body) =>
            JSON.stringify(
              (await new Function("win", `return (async () => ${body})()`)(
                document.querySelector("iframe")!.contentWindow,
              )) ?? null,
            ),
          run,
        ),
      ) as T;
    const open = async (on: typeof page, slug: string, target: string | null = DOC_KEY) => {
      const query = target ? `?target=${encodeURIComponent(target)}` : "";
      await on.send("Page.navigate", { url: `${host.baseUrl}/pages/${slug}/${query}` });
      await expect
        .poll(
          () =>
            on.evaluate(
              () =>
                !!(document.querySelector("iframe")?.contentWindow as any)?.pe?.consume ||
                document.body.innerText,
            ),
          { timeout: 10_000 },
        )
        .toBe(true);
    };
    const consume = () => inFrame<any>(other, `win.pe.consume("${PIPES}")`);
    const says = () => inFrame<string>(page, `win.document.querySelector("#says").textContent`);
    const field = (name: string) =>
      `win.document.querySelector('[aria-label="Diameter of ${name} in inches"]')`;
    const note = (name: string) => inFrame<string>(page, `${field(name)}.nextSibling.textContent`);
    const shown = (name: string) => inFrame<string>(page, `${field(name)}?.value ?? null`);
    const grid = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('[aria-label="Pod values"] [role="row"]')].map((row) =>
          [...row.querySelectorAll<HTMLElement>('[role="gridcell"],[role="columnheader"]')].map(
            (cell) => cell.innerText.trim(),
          ),
        ),
      );

    await open(other, "pipe-reader--reader");
    expect(await consume()).toEqual({
      ok: false,
      reason: `The Pod 'pipe-sizes' has not published ${PIPES} for this model since Pe started. Open its Page on this model.`,
    });
    await inFrame(
      other,
      `{ win.heard = 0; win.pe.followReading("${PIPES}", () => { win.heard++; }); }`,
    );
    const heard = () => inFrame<number>(other, "win.heard");

    await open(page, "pipe-sizes--sizes");
    await expect.poll(grid, { timeout: 10_000 }).toHaveLength(3);
    await expect.poll(heard).toBeGreaterThan(0);
    const published = await consume();
    expect(published).toMatchObject({
      ok: true,
      fields: { flow: { unit: "gpm" } },
      rows: [
        {
          element: P1,
          label: "Pipe 1",
          values: { flow: { value: 22.4, unit: "gpm" }, velocity: { value: null, unit: "ft/s" } },
        },
        { element: P2 },
      ],
    });
    expect(await inFrame(other, `win.pe.consume("mep.system.members")`)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("does not declare that it consumes 'mep.system.members'"),
    });

    const publish = (on: typeof page, name: string, rows: unknown) =>
      inFrame<any>(on, `win.pe.publish(${JSON.stringify(name)}, ${JSON.stringify(rows)})`);
    const row = (values: object, element = P1) => ({ element, label: "Pipe 1", values });
    const whole = { flow: { value: 1, unit: "gpm" }, velocity: { value: 2, unit: "ft/s" } };
    for (const [on, name, rows, error] of [
      [other, PIPES, [], "belongs to 'pipe-sizes'"],
      [page, "pipe-sizes.pumps", [], "does not declare that it publishes"],
      [page, PIPES, [row({ ...whole, head: { value: 1 } })], "declares no field 'head'"],
      [page, PIPES, [row({ flow: whole.flow })], "'velocity' is missing"],
      [
        page,
        PIPES,
        [row({ ...whole, flow: { value: 1, unit: "L/s" } })],
        "declared in gpm and was sent in L/s",
      ],
      [page, PIPES, [row(whole), row(whole)], "listed twice"],
    ] as const)
      expect(await publish(on, name, rows)).toEqual({
        ok: false,
        error: expect.stringContaining(error),
      });
    expect(await consume()).toEqual(published);

    await input.shot(join(shots, "1-grid-1600.png"));
    const CHOSEN = `[aria-label="Pod values"] [role="row"]:has([role="gridcell"]) [role="gridcell"][aria-colindex="4"]`;
    await expect.poll(() => input.click(CHOSEN)).toMatchObject({ outcome: "done" });
    await input.press("3");
    await input.press("Enter");
    await expect.poll(() => shown("Pipe 1")).toBe("3");
    await expect.poll(async () => (await grid())[1]).toEqual(["Pipe 1", "22.4", "1.02", "3"]);
    await expect
      .poll(async () => (await consume()).rows[0].values.velocity)
      .toEqual({ value: 1.02, unit: "ft/s" });

    const typeInPipe2 = async (...keys: string[]) => {
      await inFrame(page, `{ ${field("Pipe 2")}.focus(); ${field("Pipe 2")}.select(); }`);
      for (const key of keys) await input.press(key);
    };
    const velocity = async () => (await consume()).rows[1].values.velocity.value;
    const typeOver = async (first: string, ...second: string[]) => {
      const before = await velocity();
      await typeOverUnansweredSave(page, {
        save: () => typeInPipe2(first, "Enter"),
        type: () => typeInPipe2(...second),
        redrawn: () => expect.poll(velocity).not.toBe(before),
        saveAgain: () => input.press("Enter"),
      });
    };
    await typeOver("6", "Backspace");
    await expect.poll(async () => (await grid())[2]?.[3]).toBe("");
    expect(await shown("Pipe 2")).toBe("");
    await typeOver("4", "-", "1");
    await expect.poll(() => note("Pipe 2")).toMatch(/0/);
    await expect.poll(async () => (await grid())[2]?.[3]).toBe("4");
    await input.shot(join(shots, "2-typed-both-sides-1600.png"));
    await typeInPipe2("4", "Enter");
    await expect.poll(() => note("Pipe 2")).toBe("");

    await expect
      .poll(() => input.click({ role: "button", name: /^Undo Edit/ }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(() => shown("Pipe 2")).toBe("");
    expect(await shown("Pipe 1")).toBe("3");

    const pressRecord = (name: string) =>
      inFrame(
        page,
        `{ [...win.document.querySelectorAll("button")].find((b) => b.textContent === "Record ${name}").click(); }`,
      );
    expect(files()).toEqual([]);
    await pressRecord("Pipe 2");
    await expect.poll(says).toBe("Nothing is chosen for this element yet");
    await typeInPipe2("-", "1");
    await inFrame(page, `{ ${field("Pipe 1")}.focus(); }`);
    await pressRecord("Pipe 1");
    await expect.poll(() => files().length).toBe(1);
    expect(JSON.parse(readFileSync(join(decisions, files()[0]!), "utf8"))).toMatchObject({
      kind: "value",
      key: { product: "pipe-sizes", cell: "chosen", subject: `UniqueId:${P1}` },
      label: "Chosen diameter",
      value: 3,
      unit: "in",
      why: "Sized on the Page",
      recordedBy: "ana@firm",
      proposedBy: { kind: "person", key: "ana@firm" },
    });
    await expect
      .poll(() => inFrame(page, `win.document.querySelector("#pipes").textContent`))
      .toContain("3 in by ana@firm");
    await expect.poll(() => note("Pipe 2")).toMatch(/0/);

    await inFrame(page, `{ win.mine = await win.pe.cells(); }`);
    const mine = (run: string) => inFrame<any>(page, `win.mine.${run}`);
    expect(await mine(`recorded("chosen")`)).toMatchObject({
      ok: true,
      unusable: 0,
      values: [{ element: P1, value: 3, unit: "in", by: "ana@firm", contested: false }],
    });
    sawAs("ben@firm");
    await inFrame(page, `{ ${field("Pipe 1")}.focus(); ${field("Pipe 1")}.select(); }`);
    await input.press("9");
    await inFrame(
      page,
      `{ const ben = await win.pe.cells(); await ben.recorded("chosen"); await ben.set("chosen", 5, "${P1}"); win.ben = await ben.record("chosen", "${P1}"); }`,
    );
    expect(await inFrame(page, "win.ben")).toEqual({ ok: true });
    await expect.poll(async () => (await mine(`get("chosen", "${P1}")`))?.value).toBe(5);
    await expect.poll(async () => (await consume()).rows[0].values.velocity.value).toBeLessThan(1);
    await input.press("Enter");
    await expect
      .poll(() => note("Pipe 1"))
      .toBe("Diameter of Pipe 1 changed to 5 while you were typing. Press Enter again to save 9.");
    const stale = await mine(`record("chosen", "${P1}")`);
    expect(stale).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^Nothing was recorded\. .*ben@firm/),
    });
    expect(files()).toHaveLength(2);
    expect(await inFrame(other, `(await win.pe.cells()).record("note", "${P1}")`)).toEqual({
      ok: false,
      error: `The cell 'note' is not marked "record": true in pod.json, so it cannot be recorded`,
    });
    expect(files()).toHaveLength(2);

    elements = [member(P1, "Pipe 1", 0.05)];
    await host.emitDocumentChanged(2);
    await expect.poll(async () => (await consume()).rows.length).toBe(1);
    await expect.poll(grid).toHaveLength(2);

    await expect.poll(consume).not.toHaveProperty("modelChanged");

    await page.send("Page.navigate", { url: "about:blank" });
    const current = await consume();
    expect(current).toMatchObject({ ok: true, rows: [{ element: P1 }] });
    const beforeMark = await heard();
    await host.emitDocumentChanged(3);
    await expect.poll(consume).toEqual({ ...current, modelChanged: true });
    await expect.poll(heard).toBeGreaterThan(beforeMark);
    await open(page, "pipe-sizes--sizes");
    await expect.poll(consume).toEqual(current);

    const seen = await inFrame<number>(other, "win.heard");
    await host.emitDocumentChanged(4);
    await expect.poll(heard).toBeGreaterThanOrEqual(seen + 2);
    await expect.poll(consume).toEqual(current);
    await expect.poll(grid).toHaveLength(2);

    unread = true;
    await host.emitDocumentChanged(5);
    await expect
      .poll(() => page.evaluate(() => document.body.innerText))
      .toContain("The model changed after the Page read these values.");
    expect(await grid()).toHaveLength(2);
    await inFrame(page, "{ await (await win.pe.cells()).refresh(); }");
    expect(await publish(page, PIPES, [row(whole)])).toEqual({ ok: true });
    expect(await consume()).toMatchObject({ ok: true, modelChanged: true });
    await input.shot(join(shots, "5-model-changed-1600.png"));
    unread = false;
    await host.emitDocumentChanged(6);
    await expect.poll(consume).toEqual(current);

    const seenRows = [{ element: P1, label: "Pipe 1", values: { count: { value: 1 } } }];
    const runScript = (leavesModelAt: number) => {
      scriptLeavesModelAt = leavesModelAt;
      return inFrame(
        other,
        `win.pe.script("return 1;\\n", { expectedDocument: await win.pe.documentAct() })`,
      );
    };
    const publishSeen = () => publish(other, SEEN, seenRows);
    const asked = `document: ${JSON.stringify(DOC_KEY)}`;
    const direct = (on: typeof page, name: string) =>
      inFrame<any>(on, `win.pe.read("readings.value", { name: "${name}", ${asked} })`);
    const seenMark = async () => {
      const answer = await direct(other, SEEN);
      expect(answer).toMatchObject({ ok: true, rows: [{ label: "Pipe 1" }] });
      return answer.modelChanged ?? false;
    };
    expect(await runScript(6)).toBe(1);
    await host.emitDocumentChanged(7);
    expect(await publishSeen()).toEqual({ ok: true });
    expect(await seenMark()).toBe(true);
    expect(await publishSeen()).toEqual({ ok: true });
    expect(await seenMark()).toBe(true);

    await runScript(8);
    expect(await publishSeen()).toEqual({ ok: true });
    expect(await seenMark()).toBe(false);
    await host.emitDocumentChanged(8);
    await new Promise((done) => setTimeout(done, 300));
    expect(await seenMark()).toBe(false);
    await host.emitDocumentChanged(9);
    expect(await seenMark()).toBe(true);

    const undeclared = {
      ok: false,
      reason: `pod.json of 'pipe-sizes' does not declare that it consumes '${SEEN}'.`,
    };
    expect(await direct(page, SEEN)).toEqual(undeclared);
    expect(await inFrame(page, `win.pe.consume("${SEEN}")`)).toEqual(undeclared);
    expect(
      await inFrame<any>(page, `win.pe.read("pods.product", { pod: "pipe-reader", ${asked} })`),
    ).toMatchObject({ publishes: { [SEEN]: { answer: undeclared } } });
    expect(await direct(page, PIPES)).toMatchObject({ ok: true });
    expect(await inFrame<any>(other, `win.pe.consume("${SEEN}")`)).toMatchObject({
      rows: seenRows,
    });
    await expect.poll(consume).toEqual(current);

    await size(page, 620, 900);
    await expect.poll(grid).toHaveLength(2);
    await input.shot(join(shots, "3-grid-narrow-620.png"));
    await size(page, 1600, 900);

    await expect
      .poll(async () => {
        expect(await inFrame(page, `win.pe.withdraw("${PIPES}")`)).toEqual({ ok: true });
        return (await consume()).ok;
      })
      .toBe(false);
    expect(await publish(page, PIPES, [row(whole)])).toEqual({ ok: true });
    expect((await consume()).rows).toHaveLength(1);

    const before = await heard();
    const manifest = JSON.parse(podExample.manifest);
    delete manifest.readings.publishes;
    write("pipe-sizes/pod.json", JSON.stringify(manifest));
    await reconcilePackageChanges();
    await expect
      .poll(consume, { timeout: 10_000 })
      .toEqual({ ok: false, reason: `nothing on this computer publishes ${PIPES}` });
    await expect.poll(heard).toBeGreaterThan(before);
    write("pipe-sizes/pod.json", podExample.manifest);
    await reconcilePackageChanges();
    await expect.poll(async () => (await consume()).ok, { timeout: 10_000 }).toBe(true);
    await page.send("Page.navigate", { url: "about:blank" });
    await host.close();
    host = await boot();
    await open(other, "pipe-reader--reader");
    await expect
      .poll(consume, { timeout: 10_000 })
      .toMatchObject({ ok: false, reason: expect.stringContaining("has not published") });
    await open(page, "pipe-sizes--sizes");
    await expect.poll(async () => (await consume()).ok, { timeout: 10_000 }).toBe(true);
    await expect.poll(() => shown("Pipe 1")).toBe("5");
  } finally {
    await browser.close();
    await colleague.close();
    await host.close();
  }
}, 180_000);

test("Chromium: the Activity Pod, which declares nothing, opens with no Revit, shows no grid and keeps no Work and no decision", async () => {
  mkdirSync(shots, { recursive: true });
  const host = await bootHost({
    webRoot: webClient,
    setupHomes: ({ userHome }) =>
      cpSync(
        resolve(import.meta.dirname, "../../../../examples/pods/activity"),
        join(userHome, "Pods", "activity"),
        { recursive: true },
      ),
    exchange: () => jsonReply({ code: "Unavailable" }, 409),
  });
  const browser = await openBrowser({ mode: "headless" });
  try {
    await host.closeDocuments();
    await host.setSessions([]);
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Page.navigate", { url: `${host.baseUrl}/pages/activity--time-entries/` });
    await expect
      .poll(
        () =>
          page.evaluate(
            () => document.querySelector("iframe")?.contentDocument?.body?.innerText.trim() ?? "",
          ),
        { timeout: 10_000 },
      )
      .toMatch(/\w{3}/);
    await new Promise((done) => setTimeout(done, 1000));
    await gestures(page).shot(join(shots, "4-activity-no-grid.png"));
    expect(await page.evaluate(() => document.querySelectorAll('[role="grid"]').length)).toBe(0);
    expect(
      sharedPeDb(host.dbPath).raw.prepare("SELECT count(*) AS n FROM work_edit").all(),
    ).toMatchObject([{ n: 0 }]);
    expect(
      readdirSync(join(host.isolatedRoot, "shared-drive"), { recursive: true }).filter((path) =>
        String(path).includes("decisions"),
      ),
    ).toEqual([]);
  } finally {
    await browser.close();
    await host.close();
  }
}, 60_000);
