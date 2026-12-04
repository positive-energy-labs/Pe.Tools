import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { connectTypedPage, type TypedPage } from "./typed-page.ts";

const SYSTEMS = '[data-list-view][aria-label="systems"] [role="option"][data-key]';

async function click(page: TypedPage, selector: string) {
  let point: { x: number; y: number } | null = null;
  await expect
    .poll(
      async () => {
        point = await page.evaluate((selector) => {
          const element = [...document.querySelectorAll<HTMLElement>(selector)].find(
            (element) =>
              element.getClientRects().length > 0 &&
              getComputedStyle(element).visibility !== "hidden",
          );
          if (!element || element.matches(':disabled, [aria-disabled="true"]')) return null;
          const rect = element.getBoundingClientRect();
          const y = rect.top + Math.min(10, rect.height / 2);
          for (const ratio of [0.35, 0.5, 0.2, 0.65]) {
            const x = rect.left + rect.width * ratio;
            const hit = document.elementFromPoint(x, y);
            if (
              x > 0 &&
              y > 0 &&
              x < innerWidth &&
              y < innerHeight &&
              hit &&
              (hit === element || element.contains(hit)) &&
              (!element.matches('[role="option"]') ||
                !hit.closest('button, a, input, [role="button"]'))
            )
              return { x, y };
          }
          return null;
        }, selector);
        return point;
      },
      { timeout: 20_000, message: `Visible enabled control ${selector}` },
    )
    .not.toBeNull();
  if (!point) throw new Error(`Missing control ${selector}`);
  const box: { x: number; y: number } = point;
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...box });
  await page.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    ...box,
    button: "left",
    clickCount: 1,
  });
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    ...box,
    button: "left",
    clickCount: 1,
  });
}

const EXPAND_SYSTEMS = 'button[aria-label^="Expand systems" i]';

async function showSystems(page: TypedPage, row = SYSTEMS) {
  let folded = false;
  // The picture can be ready before the roster. Wait for a row or a real fold control.
  await expect
    .poll(
      async () => {
        const layout = await page.evaluate(
          ({ row, expander }) => {
            const visible = (selector: string) =>
              [...document.querySelectorAll<HTMLElement>(selector)].some(
                (node) =>
                  node.getClientRects().length > 0 &&
                  getComputedStyle(node).visibility === "visible",
              );
            return visible(row) ? "open" : visible(expander) ? "folded" : null;
          },
          { row, expander: EXPAND_SYSTEMS },
        );
        folded = layout === "folded";
        return layout;
      },
      { timeout: 20_000, message: "Systems roster or its fold control" },
    )
    .not.toBeNull();
  if (folded) await click(page, EXPAND_SYSTEMS);
}

async function openSystem(page: TypedPage, name: string) {
  const selector = `${SYSTEMS}[data-key=${JSON.stringify(name)}]`;
  await showSystems(page, selector);
  await click(page, selector);
}

function state(page: TypedPage) {
  return page.evaluate((selector) => {
    const url = new URL(location.href);
    const rows = [...document.querySelectorAll<HTMLElement>(selector)].filter(
      (row) => row.getClientRects().length > 0,
    );
    const selected = rows
      .filter((row) => row.getAttribute("aria-selected") === "true")
      .flatMap((row) => (row.dataset.key ? [row.dataset.key] : []))
      .sort();
    const pane = document.querySelector('[data-pane-id="e-picture"]');
    const picture = pane?.querySelector("[data-model-picture]");
    return {
      url: url.href,
      place: url.searchParams.get("place"),
      selected,
      rosterVisible: rows.length > 0,
      ready:
        document.readyState === "complete" &&
        ((!!picture?.getClientRects().length && !picture.matches('[data-reading="pending"]')) ||
          !!pane?.textContent?.includes("Choose a system to see its picture.")),
      alerts: [...document.querySelectorAll<HTMLElement>('[role="alert"]')]
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => {
          const detail = element.nextElementSibling?.querySelector("pre")?.textContent;
          return detail ? element.innerText + "\n" + detail : element.innerText;
        }),
    };
  }, SYSTEMS);
}

test("duct system selection stays in one Place and host Places survive reload", async () => {
  const resultPath = process.env.E2E_RESULT_PATH;
  if (!resultPath) throw new Error("E2E_RESULT_PATH is required");
  const url = new URL("/duct-systems?fixture=navigation", process.env.E2E_WEB!);
  expect(["127.0.0.1", "localhost"]).toContain(url.hostname);
  const page = await connectTypedPage();
  const checkpoints: { label: string; state: Awaited<ReturnType<typeof state>> }[] = [];
  let sourceStartupMs: number | undefined;
  let failure: unknown;
  await mkdir(dirname(resultPath), { recursive: true });
  const assertScope = async (label: string, systems: string[]) => {
    if (systems.length) await showSystems(page);
    await expect
      .poll(
        async () => {
          const current = await state(page);
          expect(current.alerts).toEqual([]);
          return {
            ready: current.ready,
            selected: current.selected,
          };
        },
        { timeout: 20_000, message: label },
      )
      .toEqual({
        ready: true,
        selected: [...systems].sort(),
      });
    checkpoints.push({ label, state: await state(page) });
  };
  try {
    const startup = Date.now();
    const navigation = await page.send("Page.navigate", { url: url.href });
    expect(navigation.errorText).toBeUndefined();
    // Cold Vite loads the client graph and pricing worker after the launcher's HTML readiness.
    // Give source boot its own budget; selection and history transitions retain their 20s limit.
    await expect
      .poll(
        async () => {
          const current = await state(page);
          expect(current.alerts).toEqual([]);
          return current.ready && !!current.place;
        },
        { timeout: 60_000, message: "cold source workspace ready" },
      )
      .toBe(true);
    sourceStartupMs = Date.now() - startup;
    console.log(`SELECTION_SOURCE_STARTUP_MS=${sourceStartupMs}`);
    await assertScope("initial whole document", []);
    const ducts = await state(page);
    const initialHistory = await page.send("Page.getNavigationHistory");
    await openSystem(page, "SA Lab");
    await assertScope("open SA Lab", ["SA Lab"]);
    await openSystem(page, "SA Office");
    await assertScope("SA Office retains SA Lab", ["SA Lab", "SA Office"]);
    expect((await state(page)).place).toBe(ducts.place);
    const selectedHistory = await page.send("Page.getNavigationHistory");
    expect(selectedHistory.currentIndex).toBe(initialHistory.currentIndex);
    expect(selectedHistory.entries.map(({ id }) => id)).toEqual(
      initialHistory.entries.map(({ id }) => id),
    );
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "K",
      code: "KeyK",
      modifiers: 10,
      windowsVirtualKeyCode: 75,
    });
    await expect
      .poll(() => page.evaluate(() => !!document.activeElement?.matches("[data-find-field] input")))
      .toBe(true);
    await page.send("Input.insertText", { text: "/pea?fixture=navigation" });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = document.activeElement?.getAttribute("aria-activedescendant");
          return !!(active && document.getElementById(active)?.matches('[data-key="link"]'));
        }),
      )
      .toBe(true);
    await page.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter" });
    await expect.poll(async () => new URL((await state(page)).url).pathname).toBe("/pea");
    const peaHistory = await page.send("Page.getNavigationHistory");
    await page.send("Page.navigateToHistoryEntry", {
      entryId: peaHistory.entries[peaHistory.currentIndex - 1]!.id,
    });
    await assertScope("Back returns to the same selection", ["SA Lab", "SA Office"]);
    expect((await state(page)).place).toBe(ducts.place);
    await page.send("Page.navigateToHistoryEntry", {
      entryId: peaHistory.entries[peaHistory.currentIndex]!.id,
    });
    await expect.poll(async () => new URL((await state(page)).url).pathname).toBe("/pea");
    await page.send("Page.navigateToHistoryEntry", {
      entryId: peaHistory.entries[peaHistory.currentIndex - 1]!.id,
    });
    await assertScope("selection survives a Forward and Back round trip", ["SA Lab", "SA Office"]);
    expect((await state(page)).place).toBe(ducts.place);

    // Fixture Places live in memory. Exercise reload with a Place owned by the host.
    const pods = new URL("/pods", url);
    expect((await page.send("Page.navigate", { url: pods.href })).errorText).toBeUndefined();
    await expect
      .poll(
        async () => {
          const current = await state(page);
          return new URL(current.url).pathname === pods.pathname && current.place;
        },
        { timeout: 20_000 },
      )
      .toBeTruthy();
    const saved = await state(page);
    const beforeReload = page.loadCount();
    await page.send("Page.reload", { ignoreCache: true });
    await expect.poll(() => page.loadCount(), { timeout: 20_000 }).toBeGreaterThan(beforeReload);
    await expect
      .poll(() => page.evaluate(() => !!document.querySelector('[data-pane-id="members"]')), {
        timeout: 20_000,
      })
      .toBe(true);
    expect((await state(page)).place).toBe(saved.place);
    checkpoints.push({ label: "host Place after reload", state: await state(page) });
    expect(page.errors, "No uncaught browser exceptions").toEqual([]);
  } catch (error) {
    failure = error;
    await writeFile(
      join(dirname(resultPath), "failure-state.json"),
      JSON.stringify(
        {
          state: await state(page).catch(String),
          errors: page.errors,
          body: await page.evaluate(() => document.body.innerText).catch(String),
        },
        null,
        2,
      ),
    );
    const screenshot = await page
      .send("Page.captureScreenshot", { format: "png" })
      .catch(() => null);
    if (screenshot)
      await writeFile(
        join(dirname(resultPath), "failure.png"),
        Buffer.from(screenshot.data, "base64"),
      );
    throw error;
  } finally {
    try {
      await writeFile(
        resultPath,
        JSON.stringify(
          {
            result: failure ? "failed" : "passed",
            checkpoints,
            sourceStartupMs,
            error: failure instanceof Error ? failure.stack : failure,
            errors: page.errors,
          },
          null,
          2,
        ),
      );
    } finally {
      await page.close();
    }
  }
});
