import { describeTarget, gestures, openBrowser, type GestureTarget } from "@pe/browser";
import type { GestureResult } from "@pe/browser";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ProofError, type Scope } from "./outcome.ts";

const PATIENCE_MS = 60_000;

export async function openPage(address: string, { signal, evidence, cleanup, check }: Scope) {
  const browser = await openBrowser({
    mode: "headless",
    home: join(evidence, "browser"),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
    viewport: { width: 1600, height: 1000 },
  });
  cleanup("the browser closes", () => browser.close());
  const page = await browser.page();
  const errors: string[] = [];
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  page.subscribe(({ method, params }) => {
    if (method !== "Runtime.exceptionThrown") return;
    const { exceptionDetails } = params as {
      exceptionDetails: { text: string; exception?: { description?: string } };
    };
    errors.push(exceptionDetails.exception?.description ?? exceptionDetails.text);
  });
  check(() => {
    if (errors.length)
      throw new ProofError("assertion-failed", `The page threw:\n${errors.join("\n")}`);
  });
  const input = gestures(page);
  const text = () => page.evaluate(() => document.body?.innerText.replace(/\s+/g, " ") ?? "");
  const shot = (name: string) => input.shot(join(evidence, name));

  async function until(what: string, gesture: () => Promise<GestureResult>) {
    const deadline = Date.now() + PATIENCE_MS;
    for (;;) {
      signal.throwIfAborted();
      const result = await gesture();
      if (result.outcome === "done") return;
      if (result.outcome !== "blocked" || Date.now() > deadline) {
        await shot("page-failed.png");
        throw new ProofError(
          "assertion-failed",
          `${what}: ${JSON.stringify(result)}\nThe page says: ${(await text()).slice(0, 3000)}`,
        );
      }
      await delay(250, undefined, { signal });
    }
  }

  await page.send("Page.navigate", { url: address });
  return {
    page,
    text,
    shot,
    click: (target: GestureTarget) =>
      until(`click ${describeTarget(target)}`, () => input.click(target)),
    async type(target: GestureTarget, value: string, { submit = false } = {}) {
      await until(`type into ${describeTarget(target)}`, () =>
        input.type(target, value, { replace: true }),
      );
      if (submit) await input.press("Enter");
    },
    choose: (target: GestureTarget, value: string) =>
      until(`choose ${value} in ${describeTarget(target)}`, () => input.choose(target, value)),
    press: (key: string) => until(`press ${key}`, () => input.press(key)),
  };
}
