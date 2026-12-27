import { gestures, openBrowser } from "@pe/browser";
import { routeAddress, subjectCode } from "@pe/host-contracts/agent";
import type { DuctsPricingData } from "@pe/ducts-contract/duct-systems/ducts-read";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { rulingDecision } from "../../../products/ducts/domain/src/rulings.ts";
import {
  openDuct,
  SPLIT_END,
  splitOpenDuct,
} from "../../../products/ducts/domain/src/split.fixture.ts";
import { elementSubject } from "../../../products/ducts/domain/src/work-subject.ts";
import { webClient } from "../../../scripts/web-paths.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { DOC_KEY } from "./action-host.ts";
import { bootRooms } from "./rooms-house-world.ts";

const shots = join(import.meta.dirname, "../../../../.artifacts/duct-split");

test("Chromium: an ignored open end is flagged when its duct is split, a person moves it to the other half, and an old ruling can be checked again", async () => {
  mkdirSync(shots, { recursive: true });
  let model = openDuct;
  const host = await bootRooms({
    webRoot: webClient,
    plans: [],
    native: {
      "host.ops.catalog": () => ({ hostContractVersion: HOST_CONTRACT_VERSION, keys: [] }),
      "ducts.snapshot.roster": () => model,
      "ducts.snapshot.walk": () => model,
      "ducts.tables": () => ({ folder: "/ashrae", tables: {}, missing: [], unsupported: {} }),
    },
  });
  await host.act("decisions.record", {
    decision: {
      kind: "value",
      key: rulingDecision("roles", elementSubject({ uniqueId: "fixture-100" })),
      label: "role at FC-1",
      value: "fan",
      why: "Recorded before inputs were kept.",
    },
    saw: [],
  });
  const browser = await openBrowser({
    mode: "headless",
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  let failed: (() => Promise<void>) | undefined;
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 2200,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const input = gestures(page);
    const shoot = (name: string) => input.shot(join(shots, `${name}.png`));
    const decided = () =>
      page.evaluate(
        () =>
          document
            .querySelector<HTMLElement>('section[aria-label="Team decisions"]')
            ?.innerText.replace(/\s+/g, " ") ?? "",
      );
    failed = async () => {
      await shoot("failed");
      console.error(await decided());
    };
    const says = (words: string) => expect.poll(decided, { timeout: 8_000 }).toContain(words);
    const quiet = (words: string) => expect.poll(decided, { timeout: 8_000 }).not.toContain(words);
    const press = (name: string | RegExp) =>
      expect
        .poll(() => input.click({ role: "button", name }), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });
    const ignored = async () => {
      const { survey }: DuctsPricingData = await host.value("ducts.pricing", { system: ["SA"] });
      return Object.keys(survey.effective.assumptions);
    };
    const open = () =>
      page.send("Page.navigate", {
        url:
          host.baseUrl +
          routeAddress("duct-systems").link(
            { system: { kind: "ids", ids: [subjectCode({ keyKind: "system-name", key: "SA" })] } },
            { target: DOC_KEY },
          ),
      });

    await open();
    await says("Can't check: it was recorded without the values it was based on.");
    await host.stage("duct-systems", [
      {
        path: ["assumptions", "open-end:fixture-5:1", "edit"],
        value: { value: { kind: "verdict", verdict: "ignore" } },
      },
    ]);
    await press("Record ignore");
    await says("ignore ana@firm");
    await shoot("1-recorded");
    await press("Keep here");
    await quiet("Can't check");
    expect(await decided()).not.toContain("Needs review");

    model = splitOpenDuct;
    await host.documentChanged(2);
    await open();
    await says("Needs review");
    await says("the end moved 6 ft");
    await says("length 10 ft → 4 ft");
    await says("The ruling was not moved.");
    expect(await ignored()).not.toContain(SPLIT_END);
    await shoot("2-needs-review");
    await press(/^Move to /);
    await quiet("Needs review");
    await says("withdrawn ana@firm");
    await says("Moved to 8 in duct · #990000001");
    const rows = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("[data-decision^='open end']")].map(
          (row) => row.dataset.decision ?? "",
        ),
      );
    await expect
      .poll(async () => (await rows()).sort(), { timeout: 8_000 })
      .toEqual(["open end at 8 in duct · #5", "open end at 8 in duct · #990000001"]);
    await expect.poll(ignored, { timeout: 8_000 }).toEqual([SPLIT_END]);
    await shoot("3-moved");
  } catch (error) {
    await failed?.();
    throw error;
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);
