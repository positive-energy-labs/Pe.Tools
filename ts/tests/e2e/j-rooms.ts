import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser, type GestureTarget } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { log, until } from "./crossing-page.ts";

const [origin, key, out, step] = process.argv.slice(2);
assert.ok(
  origin && key && out && step && /^(match-and-accept|flagged-keep-withdraw)$/.test(step),
  "usage: j-rooms.ts <host origin> <document key> <folder with j-rooms.json> <match-and-accept|flagged-keep-withdraw>",
);
const target = documentKeySchema.parse(key);
const LIMIT = Number(process.env.E2E_WAIT_MS ?? 120_000);
const plan = JSON.parse(readFileSync(join(out, "j-rooms.json"), "utf8")) as {
  view: string;
  roomSubject: string;
  roomName: string;
  reportPath?: string;
  reportFileName: string;
  reportRoomId?: string;
  expectedCfm?: number;
  oldCfm?: number;
  newCfm?: number;
};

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
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const bodyText = () => page.evaluate(() => document.body?.innerText.replace(/\s+/g, " ") ?? "");
  const shoot = (name: string) => input.shot(join(out, `${name}.png`));
  const wait = async (what: string, ok: () => Promise<boolean>) => {
    try {
      await until(what, ok, LIMIT);
    } catch (error) {
      await shoot(`j-rooms-${step}-failed`);
      throw new Error(`${what}. The page says: ${(await bodyText()).slice(0, 1500)}`, {
        cause: error,
      });
    }
    log(`PASS ${what}`);
  };
  const press = (what: string, at: GestureTarget) =>
    wait(what, async () => (await input.click(at)).outcome === "done");

  const url =
    origin +
    routeAddress("rooms").link(
      {
        view: plan.view,
        room: { kind: "ids", ids: [subjectRefCodeSchema.parse(plan.roomSubject)] },
      },
      { target },
    );
  await page.send("Page.navigate", { url });
  await wait(`${plan.roomName} details visible`, async () =>
    (await bodyText()).includes(`${plan.roomName} in the load report`),
  );

  if (step === "match-and-accept") {
    assert.ok(plan.reportPath && plan.reportRoomId && plan.expectedCfm != null);
    await press("focus Load report file cell", { role: "textbox", name: "Load report file" });
    await page.evaluate(() => {
      (document.activeElement as HTMLInputElement | null)?.select();
      return true;
    });
    await page.send("Input.insertText", { text: plan.reportPath });
    await input.press("Enter");
    await wait("load report rooms appear unmatched", async () =>
      (await bodyText()).includes("in the report not matched"),
    );

    const reportRoomId = plan.reportRoomId;
    const roomName = plan.roomName;
    await wait(`match ${roomName} to ${reportRoomId}`, async () =>
      page.evaluate(
        ({ name, id }) => {
          const select = document.querySelector<HTMLSelectElement>(
            `select[aria-label="Add a report room to ${name}"]`,
          );
          if (!select || select.disabled) return false;
          if (![...select.options].some((o) => o.value === id)) return false;
          select.value = id;
          return select.dispatchEvent(new Event("change", { bubbles: true }));
        },
        { name: roomName, id: reportRoomId },
      ),
    );
    await press(`accept ${plan.expectedCfm} cfm for ${roomName}`, {
      role: "button",
      name: `Accept actual ${plan.expectedCfm} cfm for ${roomName}`,
    });
    await wait(`citation from ${plan.reportFileName} appears`, async () =>
      (await bodyText()).includes(`from ${plan.reportFileName}`),
    );
    assert.ok(!(await bodyText()).includes("Needs review"), "unexpected Needs review under v1");
  } else {
    assert.ok(plan.oldCfm != null && plan.newCfm != null);
    const diffText = `${plan.oldCfm} → ${plan.newCfm} cfm`;
    await wait(`Needs review shows ${diffText}`, async () => {
      const text = await bodyText();
      return text.includes("Needs review:") && text.includes(diffText);
    });
    await shoot("j-rooms-flagged");

    await press(`keep ${plan.oldCfm} cfm against ${plan.reportFileName}`, {
      role: "button",
      name: `Keep ${plan.oldCfm} cfm for ${plan.roomName} against ${plan.reportFileName}`,
    });
    await wait(`Needs review clears for ${plan.roomName} after Keep`, async () => {
      const text = await bodyText();
      return (
        !text.includes(`Keep ${plan.oldCfm} against the new report`) &&
        text.includes(`Withdraw ${plan.oldCfm}`)
      );
    });

    await press(`withdraw ${plan.oldCfm} cfm for ${plan.roomName}`, {
      role: "button",
      name: `Withdraw ${plan.oldCfm} cfm for ${plan.roomName}`,
    });
    await wait(
      `Withdraw button disappears for ${plan.roomName}`,
      async () => !(await bodyText()).includes(`Withdraw ${plan.oldCfm}`),
    );
  }
  assert.deepEqual(runtimeErrors, [], `runtime errors: ${runtimeErrors.join("; ")}`);
} finally {
  await browser.close();
}
