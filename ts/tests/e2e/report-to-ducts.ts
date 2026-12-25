import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser, type GestureTarget } from "@pe/browser";
import { routeAddress, subjectCode, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { log, until } from "./crossing-page.ts";

const [origin, key, out, step] = process.argv.slice(2);
assert.ok(
  origin && key && out && step && /^(accept|revise)$/.test(step),
  "usage: report-to-ducts.ts <host origin> <document key> <folder with report-to-ducts.json> <accept|revise>",
);
const LIMIT = Number(process.env.E2E_WAIT_MS ?? 120_000);
const target = documentKeySchema.parse(key);
const plan: {
  view: string;
  room: string;
  name: string;
  part: string;
  system: string;
  report: string;
  revised: string;
} = JSON.parse(readFileSync(join(out, "report-to-ducts.json"), "utf8"));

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
  const textOf = (css: string) =>
    page.evaluate(
      (at) => document.querySelector<HTMLElement>(at)?.innerText.replace(/\s+/g, " ") ?? "",
      css,
    );
  const HOUSE = 'section[aria-label="House"]';
  const ROOM = `${HOUSE} fieldset:has(> select[aria-label^="Add a report room"])`;
  const AIRFLOW = 'section[aria-label="Room airflow"]';
  const ROW = `${AIRFLOW} li[data-room=${JSON.stringify(plan.name)}]`;
  const wait = async (what: string, ok: () => Promise<boolean>) => {
    try {
      await until(what, ok, LIMIT);
    } catch (error) {
      await input.shot(join(out, `report-to-ducts-${step}-failed.png`));
      const seen = (await textOf(HOUSE)) || (await textOf(AIRFLOW)) || (await textOf("body"));
      throw new Error(`${what}. The page says: ${seen.slice(0, 1500)}`, { cause: error });
    }
    log(`PASS ${what}`);
  };
  const says = (what: string, css: string, words: string) =>
    wait(what, async () => (await textOf(css)).includes(words));
  const press = (what: string, at: GestureTarget) =>
    wait(what, async () => (await input.click(at)).outcome === "done");
  const shoot = (name: string) => input.shot(join(out, `report-to-ducts-${name}.png`));
  const openRooms = () =>
    page.send("Page.navigate", {
      url:
        origin +
        routeAddress("rooms").link(
          {
            view: plan.view,
            room: { kind: "ids", ids: [subjectRefCodeSchema.parse(plan.room)] },
          },
          { target },
        ),
    });
  const openDucts = () =>
    page.send("Page.navigate", {
      url:
        origin +
        routeAddress("duct-systems").link(
          {
            system: {
              kind: "ids",
              ids: [subjectCode({ keyKind: "system-name", key: plan.system })],
            },
          },
          { target },
        ),
    });
  const choose = async (path: string) => {
    const file = { role: "textbox", name: "Load report file" };
    await press("the load report cell opens", file);
    await page.evaluate(() => {
      (document.activeElement as HTMLInputElement).select();
      return true;
    });
    await page.send("Input.insertText", { text: path });
    await input.press("Enter");
  };
  const accepts = () =>
    page.evaluate(
      (room) =>
        [...document.querySelectorAll("button[aria-label]")]
          .map((button) => button.getAttribute("aria-label")!)
          .find((label) => label.startsWith("Accept actual ") && label.endsWith(` for ${room}`)) ??
        null,
      plan.name,
    );

  await openRooms();
  await says("Rooms shows the chosen room", ROOM, `${plan.name} in the load report`);
  if (step === "accept") {
    await choose(plan.report);
    const add = `select[aria-label=${JSON.stringify(`Add a report room to ${plan.name}`)}]`;
    await wait("the report's rooms are offered", () =>
      page.evaluate(
        ({ add, part }) =>
          [...(document.querySelector<HTMLSelectElement>(add)?.options ?? [])].some(
            ({ value }) => value === part,
          ),
        { add, part: plan.part },
      ),
    );
    await page.evaluate(
      ({ add, part }) => {
        const select = document.querySelector<HTMLSelectElement>(add)!;
        select.value = part;
        return select.dispatchEvent(new Event("change", { bubbles: true }));
      },
      { add, part: plan.part },
    );
    await wait("the room offers the report's airflow", async () => (await accepts()) !== null);
    const label = (await accepts())!;
    const cfm = /^Accept actual (\S+) cfm for /.exec(label)![1]!;
    await press(`one click accepts ${cfm} cfm`, { role: "button", name: label });
    await wait("the airflow is recorded", async () =>
      (await textOf(ROOM)).includes(`Withdraw ${cfm}`),
    );
    await shoot("1-accepted");
    await openDucts();
    await press("Ducts looks for terminals", {
      role: "button",
      name: "Find terminals in each room",
    });
    await says("Ducts offers the room with that airflow", ROW, `${cfm} cfm`);
    await shoot("2-offered");
    await press("its terminals are accepted", { role: "button", name: `Accept ${plan.name}` });
    await says("Ducts keeps the room's terminals", ROW, "Withdraw");
    await shoot("3-priced");
    writeFileSync(join(out, "report-to-ducts-accepted.json"), JSON.stringify({ cfm: Number(cfm) }));
  } else {
    const { cfm } = JSON.parse(
      readFileSync(join(out, "report-to-ducts-accepted.json"), "utf8"),
    ) as { cfm: number };
    assert.doesNotMatch(await textOf(ROOM), /Needs review/, "flagged before the report changed");
    await choose(plan.revised);
    await says("Rooms flags the airflow", ROOM, "Needs review:");
    await says("Rooms still holds the accepted airflow", ROOM, `Withdraw ${cfm}`);
    await shoot("4-rooms-flagged");
    await openDucts();
    await wait("Ducts flags the airflow and keeps it", async () => {
      const said =
        /Needs review: the load report changed since (\S+) cfm was accepted\. This airflow was not updated\./.exec(
          await textOf(ROW),
        );
      return said !== null && Math.abs(Number(said[1]) - cfm) <= 0.05;
    });
    await shoot("5-ducts-flagged");
  }
} finally {
  await browser.close();
}
