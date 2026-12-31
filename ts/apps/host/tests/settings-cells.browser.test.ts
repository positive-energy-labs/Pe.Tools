import { gestures, openBrowser } from "@pe/browser";
import { MANUAL_J_OPT_IN_ENV } from "@pe/loads/contract/calculated-loads";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { bootHost, DOC_KEY, jsonReply } from "./action-host.ts";
import { openPeaRun, stageAsOlderPea } from "./pea-staged-permission.ts";
import { wheelToSetting } from "./settings-grid.ts";

const shots = process.env.PE_SETTINGS_SHOTS ?? join(tmpdir(), "pe-settings-cells");
const VALUE = '[role="gridcell"][aria-colindex="2"]';

test("Chromium: a setting is typed, staged and saved in the user, project and firm file, and a unit is not guessed", async () => {
  const prevManualJ = process.env[MANUAL_J_OPT_IN_ENV];
  process.env[MANUAL_J_OPT_IN_ENV] = "1";
  try {
    const owner = join(webClient, "pe-web-build.json");
    expect(
      existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
      `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
    ).toBe(resolveDesktopHostConfig().serviceName);
    mkdirSync(shots, { recursive: true });
    const homes = { user: "", firm: "", project: "" };
    const host = await bootHost({
      webRoot: webClient,
      projectHome: "a",
      setupHomes: ({ userHome, firmHome, isolatedRoot }) => {
        homes.user = userHome;
        homes.firm = firmHome;
        homes.project = join(isolatedRoot, "shared-drive", "a", "Pe.Tools");
        mkdirSync(homes.project, { recursive: true });
      },
      exchange: (_session, request) => {
        const { requestId = randomUUID(), key } = JSON.parse(request.body || "{}");
        return jsonReply(
          { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
          409,
        );
      },
    });
    await openPeaRun(host);
    await stageAsOlderPea(host);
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
      await page.send("Page.navigate", { url: `${host.baseUrl}/settings?target=${DOC_KEY}` });
      const input = gestures(page);
      const text = () => page.evaluate(() => document.body.innerText);
      const cell = (label: string) => `[data-sheet-cell="${label}"] ${VALUE}`;
      const state = (label: string) =>
        page.evaluate((selector) => {
          const at = document.querySelector<HTMLElement>(selector);
          return at && { text: at.innerText.trim(), staged: at.dataset.staged ?? null };
        }, cell(label));
      const saved = (root: string, file: string) => {
        const path = join(root, "Settings", file);
        return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
      };
      const clickCell = async (label: string) => {
        await wheelToSetting(page, label);
        await expect.poll(() => input.click(cell(label))).toMatchObject({ outcome: "done" });
      };
      const typeInto = async (label: string, words: string) => {
        await clickCell(label);
        await input.press(words[0]!);
        await expect
          .poll(() => input.type(`${cell(label)} input`, words.slice(1)))
          .toMatchObject({ outcome: "done" });
        await input.press("Enter");
      };
      const pick = async (ownerName: string, tier: string) => {
        await expect
          .poll(() =>
            page.evaluate((name) => {
              const select = document.querySelector<HTMLSelectElement>(
                'select[aria-label="Setting owner"]',
              );
              return select ? [...select.options].some((option) => option.value === name) : false;
            }, ownerName),
          )
          .toBe(true);
        const chosen = () =>
          page.evaluate(
            () =>
              document.querySelector<HTMLSelectElement>('select[aria-label="Setting owner"]')
                ?.value ?? null,
          );
        if ((await chosen()) !== ownerName) {
          await input.click('select[aria-label="Setting owner"]');
          await input.press(ownerName[0]!);
          await input.press("Enter");
        }
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                document.querySelector<HTMLSelectElement>('select[aria-label="Setting owner"]')
                  ?.value ?? null,
            ),
          )
          .toBe(ownerName);
        const choice = `fieldset[aria-label="Setting tier"] label:nth-of-type(${["user", "project", "firm"].indexOf(tier) + 1}) input`;
        await expect
          .poll(async () => {
            await input.click(choice);
            return page.evaluate(
              (selector) => !!document.querySelector<HTMLInputElement>(selector)?.checked,
              choice,
            );
          })
          .toBe(true);
      };
      const save = async (ownerName: string, tier: string) =>
        expect
          .poll(() => input.click(`[aria-label="Save ${ownerName} settings at ${tier}"]`))
          .toMatchObject({ outcome: "done" });

      await expect.poll(text).toContain("Design friction");
      await input.shot(join(shots, "0-settings.png"));

      for (const [tier, typed, root] of [
        ["firm", "0.12", homes.firm],
        ["project", "0.11", homes.project],
      ] as const) {
        await pick("ducts", tier);
        await typeInto("Design friction", typed);
        await expect.poll(() => state("Design friction")).toMatchObject({ staged: "human" });
        expect((await state("Design friction"))?.text).toContain(typed);
        expect(saved(root, "ducts.json")).toBeNull();
        await input.shot(join(shots, `1-${tier}-staged.png`));
        await save("ducts", tier);
        await expect.poll(() => saved(root, "ducts.json")?.designFriction).toBe(Number(typed));
        await expect.poll(() => state("Design friction")).toMatchObject({ staged: null });
        await input.shot(join(shots, `2-${tier}-saved.png`));
      }

      await typeInto("Design friction", "0.1 in");
      await expect.poll(text).toContain("A value with a unit is read by Revit");
      await input.shot(join(shots, "3-unit-refused.png"));
      await input.press("Escape");
      expect(saved(homes.project, "ducts.json").designFriction).toBe(0.11);

      await pick("ducts", "firm");
      await browser.send("Browser.grantPermissions", {
        permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
      });
      const paste = async (label: string, block: string) => {
        await clickCell(label);
        await page.evaluate(
          (words) => navigator.clipboard.writeText(words).then(() => true),
          block,
        );
        await input.press("Control+V");
      };
      await paste("Velocity limit supply", "950\n7 m/s");
      await expect.poll(text).toContain("A value with a unit is read by Revit");
      expect(await state("Velocity limit supply")).toMatchObject({ staged: null });
      await input.shot(join(shots, "6-paste-refused-nothing-staged.png"));
      await input.press("Escape");
      await paste("Velocity limit supply", "950\n750");
      await expect.poll(() => state("Velocity limit supply")).toMatchObject({ staged: "human" });
      await expect.poll(() => state("Velocity limit return")).toMatchObject({ staged: "human" });
      await input.shot(join(shots, "7-paste-staged.png"));
      await expect.poll(() => input.click({ name: /^Undo/ })).toMatchObject({ outcome: "done" });
      await expect.poll(() => state("Velocity limit supply")).toMatchObject({ staged: null });
      await expect.poll(() => state("Velocity limit return")).toMatchObject({ staged: null });
      await input.shot(join(shots, "8-paste-undone.png"));

      await pick("loads", "firm");
      await typeInto("Manual J tables path", "C:/firm/tables.json");
      await expect.poll(() => state("Manual J tables path")).toMatchObject({ staged: "human" });
      await save("loads", "firm");
      await expect
        .poll(() => saved(homes.firm, "loads.json")?.manualJTables)
        .toBe("C:/firm/tables.json");
      await expect
        .poll(() => state("Manual J tables path"))
        .toMatchObject({ staged: null, text: expect.stringContaining("C:/firm/tables.json") });
      await input.shot(join(shots, "9-manual-j-tables-saved.png"));

      await pick("pea", "user");
      await wheelToSetting(page, "Pea in fans");
      await expect.poll(() => state("Pea in fans")).toMatchObject({ staged: "pea" });
      await save("pea", "user");
      await expect.poll(text).toContain("Pea staged a change to its own permission");
      expect(saved(homes.user, "pea.json")).toBeNull();
      await input.shot(join(shots, "10-pea-staged-not-saved.png"));
      await expect
        .poll(() => input.click('[aria-label="Discard staged pea user settings"]'))
        .toMatchObject({ outcome: "done" });
      await expect.poll(() => state("Pea in fans")).toMatchObject({ staged: null });
      await clickCell("Pea in fans");
      await input.press("Enter");
      await expect
        .poll(() => input.click({ name: /Apply and record/ }))
        .toMatchObject({ outcome: "done" });
      await expect.poll(() => state("Pea in fans")).toMatchObject({ staged: "human" });
      await input.shot(join(shots, "4-user-staged.png"));
      await save("pea", "user");
      await expect.poll(() => saved(homes.user, "pea.json")?.standing?.fans).toBe("apply");
      await input.shot(join(shots, "5-user-saved.png"));
    } finally {
      await browser.close();
      await host.close();
    }
  } finally {
    if (prevManualJ === undefined) delete process.env[MANUAL_J_OPT_IN_ENV];
    else process.env[MANUAL_J_OPT_IN_ENV] = prevManualJ;
  }
}, 180_000);

const PODS = "saved-specs";
const DRIFT =
  "The file changed on disk after these edits were staged; discard them and stage again";
const screens = [
  {
    screen: "/settings",
    read: '"settings.machine"',
    work: "*/pe/route-state/settings*",
    file: ["firm", "Settings", "ducts.json"],
    names: ["Stage ducts firm settings", "Discard staged ducts firm settings"],
    save: "Save ducts settings at firm",
    keys: ["designFriction", "criteria"],
    answered: 409,
    refusal: (path: string) =>
      `${path} changed since its basis was adopted; adopt the current bytes and review the edits again.`,
    values: [0.09, 0.1, 0.11, 0.12, 0.13, 0.14, 0.15, 0.16],
    seconds: [0.04, 0.05, 0.06, 0.07].map((terminalDropInWg) => ({ terminalDropInWg })),
  },
  {
    screen: "/pods",
    read: '"pods.author"',
    work: "*/pe/route-state/pods*",
    file: ["user", "Pods", PODS, "settings", "spec.json"],
    names: ["Stage Pod member raw JSON", "Discard staged Pod member raw JSON"],
    save: "Save staged member",
    keys: ["first", "second"],
    answered: 202,
    refusal: () => "Member 'settings/spec.json' changed since it was read.",
    values: [1, 2, 3, 4, 5, 6, 7, 8],
    seconds: [10, 20, 30, 40],
  },
];

test.each(screens)(
  "Chromium: on $screen a second change typed at once after Save stages and saves with the first, and an outside change is refused",
  async ({
    screen,
    read,
    work,
    file,
    names,
    save: SAVE,
    keys,
    answered,
    refusal,
    values,
    seconds,
  }) => {
    const [STAGE, DISCARD] = names as [string, string];
    const [first, second] = keys as [string, string];
    let path = "";
    mkdirSync(shots, { recursive: true });
    const host = await bootHost({
      webRoot: webClient,
      setupHomes: ({ firmHome, userHome }) => {
        const [home, ...rest] = file;
        path = join(home === "firm" ? firmHome : userHome, ...rest);
        if (screen !== "/pods") return;
        mkdirSync(join(userHome, "Pods", PODS, "settings"), { recursive: true });
        writeFileSync(
          join(userHome, "Pods", PODS, "pod.json"),
          JSON.stringify({ schemaVersion: 2, id: PODS, name: "Saved specs", version: "0.1.0" }),
        );
        writeFileSync(path, JSON.stringify({ first: 0 }));
      },
      exchange: () => jsonReply({}, 409),
    });
    const browser = await openBrowser({ mode: "headless" });
    const page = await browser.page();
    const input = gestures(page);
    try {
      type Kind = "read" | "work" | "action";
      const holding = new Set<Kind>();
      const held: { readonly kind: Kind; readonly requestId: string }[] = [];
      const answers: number[] = [];
      const landings: number[] = [];
      const asked = new Map<string, string>();
      page.subscribe(({ method, params }) => {
        if (method === "Network.requestWillBeSent") {
          const { requestId, request } = params as {
            requestId: string;
            request: { postData?: string };
          };
          asked.set(requestId, request.postData ?? "");
        }
        if (method === "Network.responseReceived") {
          const { requestId, response } = params as {
            requestId: string;
            response: { url: string; status: number };
          };
          if (new URL(response.url).pathname === "/actions") answers.push(response.status);
          if (asked.get(requestId)?.includes(read)) landings.push(response.status);
        }
        if (method !== "Fetch.requestPaused") return;
        const { requestId, request } = params as {
          requestId: string;
          request: { url: string; method: string; postData?: string };
        };
        const kind = request.url.includes("/pe/reads/value")
          ? request.postData?.includes(read) && "read"
          : request.url.includes("/actions")
            ? request.method === "POST" && "action"
            : request.method === "GET" && "work";
        if (kind && holding.has(kind)) held.push({ kind, requestId });
        else void page.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
      });
      const release = async (...kinds: Kind[]) => {
        for (const kind of kinds) holding.delete(kind);
        const freed = held.filter(({ kind }) => kinds.includes(kind));
        for (const { requestId } of freed)
          await page.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
      };
      const landed = async () => {
        const before = landings.length;
        await release("read");
        await expect.poll(() => landings.slice(before)).toContain(200);
      };
      await page.send("Network.enable");
      await page.send("Fetch.enable", {
        patterns: ["*/pe/reads/value*", work, "*/actions*"].map((urlPattern) => ({ urlPattern })),
      });
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 2600,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page.send("Page.navigate", { url: `${host.baseUrl}${screen}` });

      const button = (label: string) =>
        page.evaluate((name) => {
          const at = document.querySelector(`button[aria-label="${name}"]`);
          return at && at.ariaBusy !== "true" ? at.ariaDisabled !== "true" : null;
        }, label);
      const alert = () =>
        page.evaluate(() => document.querySelector('[role="alert"]')?.textContent ?? null);
      const why = (label: string) =>
        page.evaluate((name) => {
          const at = document.querySelector(`button[aria-label="${name}"]`);
          return (
            document.getElementById(at?.getAttribute("interestfor") ?? "")?.textContent ?? null
          );
        }, label);
      const said = () => page.evaluate(() => document.body.innerText);
      const shown = () =>
        page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>(".cm-content .cm-line")]
            .map((line) => line.innerText)
            .join(" "),
        );
      const click = (name: string) =>
        expect
          .poll(() => input.click(`button[aria-label="${name}"]`))
          .toMatchObject({ outcome: "done" });
      const pressSave = async () => {
        if (screen === "/pods") await click("3 more verbs");
        await click(SAVE);
      };
      const idle = () => expect.poll(() => button(DISCARD)).not.toBe(true);
      const type = async (change: Record<string, unknown>) => {
        const next = JSON.stringify({ ...JSON.parse(await shown()), ...change });
        await page.evaluate(() => {
          document.querySelector<HTMLElement>(".cm-content")!.focus();
          return true;
        });
        await input.press("Control+A");
        await page.send("Input.insertText", { text: next });
      };
      const staged = async () => {
        const before = await alert();
        await click(STAGE);
        await expect
          .poll(async () => {
            const now = await alert();
            return { staged: await button(DISCARD), refused: now === before ? null : now };
          })
          .toEqual({ staged: true, refused: null });
      };
      const disk = () => JSON.parse(readFileSync(path, "utf8"));
      const saves = async (expected: Record<string, unknown>) => {
        await pressSave();
        await expect.poll(disk).toMatchObject(expected);
        await idle();
      };

      if (screen === "/settings") {
        await expect
          .poll(async () => {
            await page.evaluate(() => {
              const select = document.querySelector<HTMLSelectElement>(
                'select[aria-label="Setting owner"]',
              );
              if (!select || select.value === "ducts") return true;
              Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(
                select,
                "ducts",
              );
              return select.dispatchEvent(new Event("change", { bubbles: true }));
            });
            return button("Stage ducts user settings");
          })
          .toBe(false);
        await expect
          .poll(async () => {
            await input.click('fieldset[aria-label="Setting tier"] label:nth-of-type(3) input');
            return button(STAGE);
          })
          .toBe(false);
      } else {
        await expect
          .poll(() => input.click({ name: /spec\.json/ }))
          .toMatchObject({ outcome: "done" });
        await click("Edit raw JSON");
      }
      await expect.poll(() => button(STAGE)).toBe(false);
      await expect.poll(shown).toContain("}");

      await type({ [first]: values[0] });
      await staged();
      await saves({ [first]: values[0] });
      const rounds: Kind[][] = [["read"], ["action", "read"], ["work", "read"]];
      for (const [index, holds] of rounds.entries()) {
        const [one, two] = [values[index + 1]!, seconds[index]!];
        await type({ [first]: one });
        await staged();
        for (const kind of holds) holding.add(kind);
        if (holds.length > 1) {
          await pressSave();
          await expect.poll(() => held.some(({ kind }) => kind === holds[0])).toBe(true);
          await type({ [second]: two });
          holding.delete(holds[0] as "action");
          await release(holds[0]!);
          await expect.poll(disk).toMatchObject({ [first]: one });
          await expect.poll(async () => (await said()).includes("You staged")).toBe(false);
        } else {
          await saves({ [first]: one });
          await type({ [second]: two });
        }
        await staged();
        expect(held.some(({ kind }) => kind === "read")).toBe(true);
        await input.shot(join(shots, `after-save${screen.replace("/", "-")}-${holds[0]}.png`));
        await saves({ [first]: one, [second]: two });
        await release("read");
        await expect
          .poll(async () => JSON.parse(await shown()))
          .toMatchObject({ [first]: one, [second]: two });
      }

      for (const [index, lands] of (
        ["after Save", "before Stage", "after Stage"] as const
      ).entries()) {
        const outside = { [first]: values[5 + index], [second]: seconds[3] };
        await type({ [first]: values[4] });
        await staged();
        holding.add("read");
        await saves({ [first]: values[4] });
        await expect.poll(() => held.some(({ kind }) => kind === "read")).toBe(true);
        await type({ [second]: seconds[0] });
        const typed = await shown();
        writeFileSync(path, JSON.stringify(outside));
        if (lands === "before Stage") await landed();
        expect(await shown()).toBe(typed);
        await staged();
        if (lands === "after Stage") await landed();
        expect(await shown()).toBe(typed);
        if (lands !== "after Save") await expect.poll(said).toContain(DRIFT);
        else expect(await said()).not.toContain(DRIFT);
        if (lands !== "after Save" && screen === "/settings") {
          expect({ enabled: await button(SAVE), why: await why(SAVE) }).toEqual({
            enabled: false,
            why: DRIFT,
          });
        } else {
          const before = answers.length;
          await pressSave();
          await expect.poll(alert).toContain(refusal(path));
          expect(answers[before]).toBe(answered);
        }
        await input.shot(
          join(shots, `outside${screen.replace("/", "-")}-${lands.replace(" ", "-")}.png`),
        );
        expect(disk()).toEqual(outside);
        await release("read");
        await click(DISCARD);
        await expect.poll(async () => JSON.parse(await shown())).toMatchObject(outside);
        expect(disk()).toEqual(outside);
      }
    } finally {
      await browser.close();
      await host.close();
    }
  },
  120_000,
);

test("Chromium: Save at once after Enter keeps one or several edits, stops on a refused edit, and refuses foreign changes in plain words", async () => {
  let firm = "";
  const host = await bootHost({
    webRoot: webClient,
    setupHomes: ({ firmHome }) => void (firm = firmHome),
    exchange: () => jsonReply({}, 409),
  });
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
    await page.send("Page.navigate", { url: `${host.baseUrl}/settings` });
    const input = gestures(page);
    const cell = (label: string) => `[data-sheet-cell="${label}"] ${VALUE}`;
    const text = () => page.evaluate(() => document.body.innerText);
    const saved = () => {
      const p = join(firm, "Settings", "ducts.json");
      return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
    };
    const saveSel = 'button[aria-label="Save ducts settings at firm"]';
    const held: string[] = [];
    page.subscribe(({ method, params }) => {
      if (method === "Fetch.requestPaused") held.push((params as { requestId: string }).requestId);
    });
    await expect.poll(text).toContain("Design friction");
    await input.click('select[aria-label="Setting owner"]');
    await input.press("d");
    await input.press("Enter");
    const firmChoice = 'fieldset[aria-label="Setting tier"] label:nth-of-type(3) input';
    await expect
      .poll(async () => {
        await input.click(firmChoice);
        return page.evaluate(
          (s) => !!document.querySelector<HTMLInputElement>(s)?.checked,
          firmChoice,
        );
      })
      .toBe(true);
    const typeAndEnter = async (label: string, words: string) => {
      await wheelToSetting(page, label);
      await expect.poll(() => input.click(cell(label))).toMatchObject({ outcome: "done" });
      await input.press(words[0]!);
      await expect
        .poll(() => input.type(`${cell(label)} input`, words.slice(1)))
        .toMatchObject({ outcome: "done" });
      await input.press("Enter");
    };
    const hold = (urlPattern: string) => page.send("Fetch.enable", { patterns: [{ urlPattern }] });
    const releaseOne = async () => {
      await expect.poll(() => held.length).toBeGreaterThan(0);
      await page.send("Fetch.continueRequest", { requestId: held.shift()! });
    };
    const saveReady = () =>
      expect
        .poll(() =>
          page.evaluate(
            (s) => document.querySelector(s)?.getAttribute("aria-disabled") ?? null,
            saveSel,
          ),
        )
        .toBeNull();
    const clickSave = async () =>
      expect(await input.click(saveSel)).toMatchObject({ outcome: "done" });

    await typeAndEnter("Design friction", "0.12");
    await clickSave();
    await expect.poll(saved).toMatchObject({ designFriction: 0.12 });

    await typeAndEnter("Design friction", "0.11");
    await saveReady();
    await hold("*/pe/cells/edit*");
    await typeAndEnter("Velocity limit supply", "950");
    await clickSave();
    await releaseOne();
    await expect
      .poll(saved)
      .toMatchObject({ designFriction: 0.11, criteria: { velocityLimitFpm: { supply: 950 } } });
    await page.send("Fetch.disable");

    await typeAndEnter("Design friction", "0.13");
    await saveReady();
    await typeAndEnter("Design friction", "0.1 in");
    await expect.poll(text).toContain("A value with a unit is read by Revit");
    await input.press("Escape");
    await clickSave();
    await expect.poll(saved).toMatchObject({ designFriction: 0.13 });

    await typeAndEnter("Design friction", "0.14");
    await saveReady();
    await hold("*/pe/cells/edit*");
    await typeAndEnter("Design friction", "0.1 in");
    await clickSave();
    await releaseOne();
    await expect.poll(text).toContain("A value with a unit is read by Revit");
    expect(saved().designFriction).toBe(0.13);
    await input.press("Escape");

    const hdrs = { "content-type": "application/json", "x-pe-runtime-service": host.serviceName };
    const { revision } = (await page.evaluate(
      (h) =>
        fetch("/pe/route-state/settings?file=firm/Settings/ducts.json", { headers: h }).then((r) =>
          r.json(),
        ),
      hdrs,
    )) as { revision: number };
    await hold("*/pe/route-state/settings*");
    const target = { at: "setting", tier: "firm", owner: "ducts", path: ["designFriction"] };
    const key = {
      binding: "file",
      route: "settings",
      file: { home: "firm", path: "Settings/ducts.json" },
    };
    const body = JSON.stringify({
      edits: [{ target, value: 0.15 }],
      seen: [{ key, revision }],
      meta: { surface: { kind: "route", id: "settings" }, gestureId: randomUUID() },
    });
    expect(
      await page.evaluate(
        (p) => fetch("/pe/cells/edit", { method: "POST", ...p }).then((r) => r.json()),
        { headers: hdrs, body },
      ),
    ).toMatchObject({ ok: true });
    await clickSave();
    await expect
      .poll(text)
      .toContain("This changed while you were working. Review the updated values, then try again.");
    expect(await text()).not.toMatch(/route:|input\.work|revision/i);
    expect(saved().designFriction).toBe(0.13);
  } finally {
    await browser.close();
    await host.close();
  }
}, 90_000);
