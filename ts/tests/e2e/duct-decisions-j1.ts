import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { routeAddress, subjectCode } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { log, until } from "./crossing-page.ts";

const [origin, key, out, mode] = process.argv.slice(2);
assert.ok(
  origin && key && out && mode && /^(record|see|linked-record|linked-see)$/.test(mode),
  "usage: duct-decisions-j1.ts <host origin> <document key> <folder with j1-page.json> <record|see|linked-record|linked-see>",
);
const LIMIT = Number(process.env.E2E_WAIT_MS ?? 120_000);
export type J1PageSpec = {
  system: string;
  tag: string;
  elementId?: number;
  markers?: string[];
  note?: string;
};
const spec = JSON.parse(readFileSync(join(out, "j1-page.json"), "utf8")) as J1PageSpec;

const browser = await openBrowser({
  mode: "headless",
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 2200,
    height: 1200,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const bodyText = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
  const decisionRows = () =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('section[aria-label="Team decisions"] li')].map(
        (li) => li.innerText.replace(/\s+/g, " "),
      ),
    );
  const wait = async (what: string, ok: () => Promise<boolean>) => {
    try {
      await until(what, ok, LIMIT);
    } catch (error) {
      await input.shot(join(out, `j1-${spec.tag}-${mode}-failed.png`));
      throw new Error(
        `${what}. Team decisions rows: ${JSON.stringify(await decisionRows()).slice(0, 1500)}. Page says: ${(await bodyText()).slice(0, 800)}`,
        { cause: error },
      );
    }
    log(`PASS ${what}`);
  };
  const press = (name: string | RegExp) =>
    wait(
      `pressed ${name}`,
      async () => (await input.click({ role: "button", name })).outcome === "done",
    );
  const type = (name: string | RegExp, words: string) =>
    wait(
      `typed into ${name}`,
      async () => (await input.type({ role: "textbox", name }, words)).outcome === "done",
    );

  const link = routeAddress("duct-systems").link(
    { system: { kind: "ids", ids: [subjectCode({ keyKind: "system-name", key: spec.system })] } },
    { target: documentKeySchema.parse(key) },
  );
  await page.send("Page.navigate", {
    url: origin + link + (mode === "see" || mode === "record" ? "" : "&context=glass"),
  });

  if (mode === "record" || mode === "see") {
    const markers = spec.markers ?? (spec.elementId != null ? [`#${spec.elementId}`] : []);
    assert.ok(markers.length > 0, "j1-page.json needs elementId or markers for record/see mode");
    if (mode === "record") await press("Record ignore");
    await wait(`Team decisions shows ignore on ${markers.join(" or ")}`, async () => {
      const rulings = await decisionRows();
      return rulings.some(
        (said) =>
          said.includes("open end at ") &&
          markers.some((marker) => said.includes(marker)) &&
          /\bignore \S/.test(said) &&
          !/Needs review|Can't check/.test(said),
      );
    });
    await input.shot(join(out, `j1-${spec.tag}-${mode}.png`));
  } else {
    assert.ok(spec.note, "j1-page.json needs note for linked modes");
    await wait("the 3D canvas is present", async () =>
      Boolean(await input.locate("[data-model-picture] canvas")),
    );
    let tries = 0;
    await wait("clicked a linked Structural Framing element", async () => {
      const canvas = await input.locate("[data-model-picture] canvas");
      if (!canvas) return false;
      const at = {
        x: canvas.x + canvas.width * (0.4 + 0.05 * (Math.floor(tries / 10) % 5)),
        y: canvas.y + canvas.height * (0.25 + 0.05 * (tries++ % 10)),
        button: "left" as const,
        clickCount: 1,
      };
      await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
      await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
      return (await bodyText()).includes("Structural Framing in a link");
    });
    if (mode === "linked-record") {
      await type(/^Decision about Structural/, spec.note);
      await press(`Record ${spec.note}`);
    }
    await wait(`the linked element shows ${spec.note}`, async () =>
      (await bodyText()).includes(spec.note!),
    );
    await input.shot(join(out, `j1-${spec.tag}-${mode}.png`));
  }
} finally {
  await browser.close();
}
