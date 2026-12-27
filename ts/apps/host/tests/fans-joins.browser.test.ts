import { gestures, openBrowser } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { lastPersonState, sawPerson } from "../src/last-person.ts";
import { DOC_KEY } from "./action-host.ts";
import { gapWalk, JOIN_SET } from "./fans-joins-world.ts";
import { bootFans, FAN, fanWorld } from "./fans-put-back-world.ts";

const shots = join(import.meta.dirname, "../../../../.artifacts/fans-joins");
const shot = process.env.PE_JOINS_SHOT ?? "rows";

test("Chromium: a 3.2 in gap is treated as joined in one press for this calculation only; a 35 in gap can only be selected in Revit", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const host = await bootFans(fanWorld(JOIN_SET, { walk: gapWalk(3.2, 35) }), webClient);
  mkdirSync(join(host.project, "Pe.Tools", ".pe", "decisions", JOIN_SET), { recursive: true });
  sawPerson(
    lastPersonState({ ...resolveDesktopHostConfig(), stateTree: () => stateTree(host.stateDir) }),
    "ben@firm",
  );
  const browser = await openBrowser({ mode: "headless" });
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const rows = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("[data-blocker]")]
          .filter((row) => row.querySelector('[aria-label="inferred-join"]'))
          .map((row) => (row as HTMLElement).innerText.replace(/\s+/g, " ")),
      );
    const shoot = async (name: string) => {
      await page.evaluate(() => {
        const row = [...document.querySelectorAll("[data-blocker]")].find((one) =>
          one.querySelector('[aria-label="inferred-join"]'),
        );
        row?.closest("[data-tier-group]")?.scrollIntoView({ block: "start" });
        return null;
      });
      const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
        data: string;
      };
      writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
    };
    await page.send("Page.navigate", {
      url:
        host.baseUrl +
        routeAddress("fans").link(
          { fan: { kind: "ids", ids: [subjectRefCodeSchema.parse(`${FAN}#port:0`)] } },
          { target: DOC_KEY },
        ),
    });
    await expect.poll(async () => (await rows()).length, { timeout: 15_000 }).toBe(2);
    await shoot(shot);
    const [near, far] = (await rows()).sort((a, b) => a.length - b.length);
    const ledger = await page.evaluate(() =>
      (document.querySelector("[data-calc-ledger]") as HTMLElement).innerText.replace(/\s+/g, " "),
    );
    expect(ledger).not.toMatch(/heal/i);
    const all = [near, far].join(" | ");
    expect(all).toContain("Treat as joined");
    expect(all).toContain("for this calculation only, nothing changes in Revit · 3.2 in gap to");
    expect(all).toContain("Select in Revit");
    expect(all).toContain("35.0 in gap to");
    expect(all.match(/Treat as joined/g)).toHaveLength(1);
    const input = gestures(page);
    await expect
      .poll(() => input.click({ role: "button", name: /^Treat as joined/ }), { timeout: 8_000 })
      .toMatchObject({ outcome: "done" });
    await expect.poll(async () => (await rows()).length, { timeout: 15_000 }).toBe(1);
    expect((await rows())[0]).toContain("35.0 in gap to");
    await shoot(`${shot}-joined`);
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);
