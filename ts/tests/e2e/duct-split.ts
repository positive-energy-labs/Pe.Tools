import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { routeAddress, subjectCode } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { log, until } from "./crossing-page.ts";

const [origin, key, out, step] = process.argv.slice(2);
assert.ok(
  origin && key && out && step && /^(record|move|stay)$/.test(step),
  "usage: duct-split.ts <host origin> <document key> <folder with duct-split.json> <record|move|stay>",
);
const LIMIT = Number(process.env.E2E_WAIT_MS ?? 120_000);
const { system, made } = JSON.parse(readFileSync(join(out, "duct-split.json"), "utf8")) as {
  system: string;
  made: number | null;
};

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
  const decided = () =>
    page.evaluate(
      () =>
        document
          .querySelector<HTMLElement>('section[aria-label="Team decisions"]')
          ?.innerText.replace(/\s+/g, " ") ?? "",
    );
  const wait = async (what: string, ok: () => Promise<boolean>) => {
    try {
      await until(what, ok, LIMIT);
    } catch (error) {
      await input.shot(join(out, `duct-split-${step}-failed.png`));
      throw new Error(`${what}. Team decisions says: ${(await decided()).slice(0, 1500)}`, {
        cause: error,
      });
    }
    log(`PASS ${what}`);
  };
  const press = (name: string | RegExp) =>
    wait(
      `pressed ${name}`,
      async () => (await input.click({ role: "button", name })).outcome === "done",
    );
  const shoot = (name: string) => input.shot(join(out, `duct-split-${step}-${name}.png`));

  await page.send("Page.navigate", {
    url:
      origin +
      routeAddress("duct-systems").link(
        { system: { kind: "ids", ids: [subjectCode({ keyKind: "system-name", key: system })] } },
        { target: documentKeySchema.parse(key) },
      ),
  });
  if (step === "record") {
    await press("Record ignore");
    await wait("the ruling is recorded and has nothing to review", async () => {
      const [, ...rulings] = (await decided()).split("open end at ");
      return rulings.some(
        (said) => /\bignore \S/.test(said) && !/Needs review|Can't check/.test(said),
      );
    });
    await shoot("recorded");
  } else {
    await wait("the split duct needs review", async () => /Needs review: /.test(await decided()));
    const said = await decided();
    log(`SAID ${/Needs review: .*?The ruling was not \w+\./.exec(said)?.[0] ?? said}`);
    await shoot("needs-review");
    assert.match(said, /length [\d.]+ ft → [\d.]+ ft/, "the length change is named");
    const move = await input.locate({ role: "button", name: /^Move to / });
    if (step === "move") {
      assert.match(said, /the end moved [\d.]+ ft/, "the moved end is named");
      assert.match(said, /The ruling was not moved\./, "nothing moved by itself");
      assert.ok(move, "no offer to move the ruling to the other half");
      await press(/^Move to /);
    } else {
      assert.match(said, /The ruling was not changed\./, "nothing changed by itself");
      assert.doesNotMatch(said, /the end moved/, "the ruled end did not move");
      assert.equal(move, null, "the ruled end stayed, yet a move is offered");
      await press("Keep here");
    }
    await wait("nothing is left to review", async () => !/Needs review/.test(await decided()));
    if (step === "move")
      await wait("the old ruling says where it went", async () =>
        new RegExp(`Moved to .*\\b${made}\\b`).test(await decided()),
      );
    await shoot("settled");
  }
} finally {
  await browser.close();
}
