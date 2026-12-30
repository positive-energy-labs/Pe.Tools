import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { gestures, openBrowser, type BrowserPage } from "@pe/browser";
import { takeLane } from "../../scripts/lane.ts";
import { checkoutBrowserOrigin, checkoutHostArgs, wait } from "./owned-runtime.ts";

export const log = (line: string) => process.stdout.write(`${line}\n`);

export async function startHost(hostDir: URL, env: NodeJS.ProcessEnv, built: boolean) {
  await takeLane("suite");
  const args = built
    ? [
        "scripts/run-t3-pe.ts",
        "--no-revit",
        "--no-tray",
        ...(process.env.T3CODE_PE_DIR ? ["--t3-dir", process.env.T3CODE_PE_DIR] : []),
      ]
    : checkoutHostArgs(false);
  const host = spawn(process.execPath, args, {
    cwd: hostDir,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  const capture = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-16000));
  host.stdout?.on("data", capture);
  host.stderr?.on("data", capture);
  const origin = await wait(
    async () => {
      if (host.exitCode !== null) throw Error(`Host exited during startup:\n${output}`);
      return checkoutBrowserOrigin(output, built);
    },
    "host origin",
    180_000,
  );
  return { host, origin, output: () => output };
}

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
