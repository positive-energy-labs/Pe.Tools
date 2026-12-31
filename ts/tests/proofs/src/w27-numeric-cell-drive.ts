import { gestures, type GesturePage } from "@pe/browser";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vite-plus/test";

export function assertW27RawDetail(envelope: unknown) {
  const rawDetailResult = (
    envelope as {
      result?: {
        result?: {
          results?: Array<{ ok?: boolean; code?: string; error?: string; current?: unknown }>;
        };
      };
    }
  )?.result?.result?.results?.[0];
  expect(rawDetailResult).toMatchObject({
    ok: false,
    code: "invalid-value",
    error: "A value is required for Double parameter 'W27_Flow'.",
  });
  expect(rawDetailResult?.current).toBeTruthy();
  return rawDetailResult;
}

export async function driveW27NumericCell(page: GesturePage, evidenceDir?: string) {
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const readCell = () =>
    page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]');
      return {
        val: el?.querySelector(".pe-grid-cell-value")?.textContent?.trim() ?? null,
        staged: el?.getAttribute("data-staged") ?? null,
        hint: el?.getAttribute("data-hint") ?? "",
        body: document.body.innerText.replace(/\s+/g, " "),
      };
    });

  try {
    await expect
      .poll(
        () =>
          readCell().then(
            (c) =>
              Boolean(c.val?.includes("300")) &&
              !c.hint.includes("Reading Parameter Values Work") &&
              /\br0\b/.test(c.body),
          ),
        { timeout: 30_000, interval: 150 },
      )
      .toBe(true);

    await expect
      .poll(() => input.click('[data-grid-cell="0:1"]'))
      .toMatchObject({ outcome: "done" });
    await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
    await expect
      .poll(() => input.type(".pe-grid-cell input", "525 CFM", { replace: true }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
    await expect
      .poll(readCell, { timeout: 20_000, interval: 150 })
      .toMatchObject({ staged: "human", val: expect.stringContaining("525") });

    await expect
      .poll(() => input.click({ role: "button", name: "Write to Revit" }))
      .toMatchObject({ outcome: "done" });
    await expect
      .poll(() => input.click({ role: "button", name: "apply" }))
      .toMatchObject({ outcome: "done" });
    await expect
      .poll(readCell, { timeout: 30_000, interval: 150 })
      .toMatchObject({ staged: null, val: expect.stringContaining("525") });

    if (evidenceDir) {
      const shot = (await page.send("Page.captureScreenshot", { format: "png" })) as {
        data: string;
      };
      writeFileSync(join(evidenceDir, "w27-live-applied.png"), Buffer.from(shot.data, "base64"));
    }
    return await readCell();
  } catch (err) {
    if (evidenceDir) {
      const failShot = (await page
        .send("Page.captureScreenshot", { format: "png" })
        .catch(() => null)) as { data?: string } | null;
      if (failShot?.data)
        writeFileSync(
          join(evidenceDir, "w27-live-failure.png"),
          Buffer.from(failShot.data, "base64"),
        );
      const dom = await readCell().catch((e) => ({ err: String(e) }));
      writeFileSync(join(evidenceDir, "failure-dom.json"), JSON.stringify(dom, null, 2));
    }
    throw err;
  }
}
