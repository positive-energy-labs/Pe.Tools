import { gestures, openBrowser } from "@pe/browser";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { bootHost, DOC_KEY, jsonReply } from "./action-host.ts";

const shots = process.env.PE_SETTINGS_SHOTS ?? join(tmpdir(), "pe-settings-cells");
const VALUE = '[role="gridcell"][aria-colindex="2"]';

test("Chromium: a setting is typed, staged and saved in the user, project and firm file, and a unit is not guessed", async () => {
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
    const typeInto = async (label: string, words: string) => {
      await expect.poll(() => input.click(cell(label))).toMatchObject({ outcome: "done" });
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
      await expect
        .poll(() =>
          input.click(
            `fieldset[aria-label="Setting tier"] label:nth-of-type(${["user", "project", "firm"].indexOf(tier) + 1}) input`,
          ),
        )
        .toMatchObject({ outcome: "done" });
    };
    const save = async (ownerName: string, tier: string) =>
      expect
        .poll(() => input.click(`[aria-label="Save ${ownerName} settings at ${tier}"]`))
        .toMatchObject({ outcome: "done" });

    await expect.poll(text, { timeout: 30_000 }).toContain("Design friction");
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
      await expect.poll(() => input.click(cell(label))).toMatchObject({ outcome: "done" });
      await page.evaluate((words) => navigator.clipboard.writeText(words).then(() => true), block);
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

    await pick("pea", "user");
    await expect.poll(() => input.click(cell("Pea in fans"))).toMatchObject({ outcome: "done" });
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
}, 180_000);
