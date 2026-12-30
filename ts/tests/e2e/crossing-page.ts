import assert from "node:assert/strict";
import { gestures, openBrowser, type BrowserPage } from "@pe/browser";
import { wait } from "./owned-runtime.ts";

export const log = (line: string) => process.stdout.write(`${line}\n`);

export async function openPage(origin: string, home: string) {
  const browser = await openBrowser({
    mode: "headless",
    home,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  const errors: string[] = [];
  page.subscribe(({ method, params }) => {
    if (method === "Runtime.exceptionThrown")
      errors.push(
        JSON.stringify((params as any).exceptionDetails?.exception?.description ?? params),
      );
  });
  return { browser, page, errors, origin };
}

export const until = async <T>(
  what: string,
  check: () => Promise<T | undefined | false>,
  ms = 120_000,
) => wait(async () => (await check()) || undefined, what, ms) as Promise<T>;

export async function press(
  page: BrowserPage,
  target: Parameters<ReturnType<typeof gestures>["click"]>[0],
) {
  const result = await gestures(page as never).click(target);
  assert.equal(
    result.outcome,
    "done",
    `press ${JSON.stringify(target)}: ${JSON.stringify(result)}`,
  );
}
