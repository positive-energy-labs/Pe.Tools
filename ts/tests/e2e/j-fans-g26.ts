import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { log, until } from "./crossing-page.ts";

const [origin, key, out] = process.argv.slice(2);
assert.ok(
  origin && key && out,
  "usage: j-fans-g26.ts <host origin> <document key> <folder with j-fans-g26.json>",
);
const target = documentKeySchema.parse(key);
const LIMIT = Number(process.env.E2E_WAIT_MS ?? 180_000);
const plan = JSON.parse(readFileSync(join(out, "j-fans-g26.json"), "utf8")) as {
  writable: { code: string; mark: string | null } | null;
  unwritable: {
    code: string;
    mark: string | null;
    blockers: { id: string; kind: string; elementId: number; says: string; fix: string }[];
  } | null;
};
assert.ok(plan.writable || plan.unwritable, "j-fans-g26.json must include writable or unwritable");

const browser = await openBrowser({
  mode: "headless",
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
const runtimeErrors: string[] = [];
try {
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  page.subscribe(({ method, params }) => {
    if (method === "Runtime.exceptionThrown")
      runtimeErrors.push(
        JSON.stringify(
          (params as { exceptionDetails?: { exception?: { description?: string } } })
            .exceptionDetails?.exception?.description ?? params,
        ),
      );
  });
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 1100,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const bodyText = () => page.evaluate(() => document.body?.innerText.replace(/\s+/g, " ") ?? "");
  const wait = async (what: string, ok: () => Promise<boolean>) => {
    try {
      await until(what, ok, LIMIT);
    } catch (error) {
      await input.shot(join(out, "j-fans-g26-failed.png"));
      throw new Error(`${what}. The page says: ${(await bodyText()).slice(0, 1500)}`, {
        cause: error,
      });
    }
    log(`PASS ${what}`);
  };
  const openFan = async (code: string, label: string) => {
    const ids = [subjectRefCodeSchema.parse(code)];
    await page.send("Page.navigate", {
      url: origin + routeAddress("fans").link({ fan: { kind: "ids", ids } }, { target }),
    });
    let last = "";
    await wait(`Fans page settles on ${label}`, async () => {
      const text = await bodyText();
      const ready = /required ESP/i.test(text) && text === last;
      last = text;
      return ready;
    });
    return last;
  };

  if (plan.writable) {
    const writableText = await openFan(plan.writable.code, plan.writable.mark ?? "writable fan");
    assert.match(writableText, /in-wg/i, "writable fan must show required ESP in in-wg");
    assert.doesNotMatch(writableText, /\bHTTP 500\b|Internal Server Error/i, "no 500 error in UI");
    await input.shot(join(out, plan.unwritable ? "j-fans-g26-writable.png" : "j-fans-g26.png"));
    writeFileSync(join(out, "j-fans-g26-writable.txt"), writableText);
  }

  if (plan.unwritable) {
    const unwritableText = await openFan(
      plan.unwritable.code,
      plan.unwritable.mark ?? "unwritable fan",
    );
    assert.doesNotMatch(
      unwritableText,
      /\bHTTP 500\b|Internal Server Error/i,
      "no 500 error in UI",
    );
    const rendered = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("[data-blocker]")].map((el) => ({
        id: el.dataset.blocker ?? "",
        text: el.innerText.replace(/\s+/g, " "),
        fixLinks: [...el.querySelectorAll<HTMLAnchorElement>("[data-ducts-fix]")].map((a) => ({
          says: a.innerText.trim(),
          href: a.getAttribute("href") ?? "",
        })),
      })),
    );
    assert.ok(rendered.length > 0, "unwritable fan must render at least one [data-blocker] row");
    const expectedKinds = new Set(plan.unwritable.blockers.map((b) => b.kind));
    const expectedIds = new Set(plan.unwritable.blockers.map((b) => b.id));
    assert.ok(
      rendered.some((r) => expectedIds.has(r.id)),
      `rendered blockers ${JSON.stringify(rendered.map((r) => r.id))} must include an expected blocker from ${JSON.stringify([...expectedIds])}`,
    );
    if (expectedKinds.has("write-target") || expectedKinds.has("no-flow")) {
      const hasSettingsOrFamilyFix = rendered.some(
        (r) =>
          r.fixLinks.length > 0 || /settings|family|parameter|map flow|set .*flow/i.test(r.text),
      );
      assert.ok(
        hasSettingsOrFamilyFix,
        `write-target/no-flow blocker must state Settings or family fix: ${JSON.stringify(rendered)}`,
      );
    }
    await input.shot(join(out, "j-fans-g26.png"));
    writeFileSync(join(out, "j-fans-g26-unwritable.txt"), unwritableText);
    log(`PASS unwritable fan shows ${rendered.length} blocker(s) with fix guidance`);
  }
  assert.deepEqual(runtimeErrors, [], `runtime errors: ${runtimeErrors.join("; ")}`);
} finally {
  await browser.close();
}
