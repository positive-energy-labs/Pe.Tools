import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserPage } from "@pe/browser";
import type { RecentDocument } from "@pe/host-contracts/pe-revit-contract";
import { fakeSdk } from "../isolated-home/fake-sdk.ts";
import { log, openPage, startHost, until as untilFor } from "./crossing-page.ts";
import { exited, stopOwned } from "./owned-runtime.ts";

export const until = <T>(what: string, check: () => Promise<T | undefined | false>) =>
  untilFor(what, check, 20_000);

export async function sdkWorld(name: string, out: string) {
  mkdirSync(out, { recursive: true });
  const root = await mkdtemp(join(tmpdir(), `pe-${name}-`));
  const sdk = fakeSdk(root);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: sdk.path,
    PE_LANE: "dev",
    PE_TOOLS_PRODUCT_HOME: join(root, "home"),
    PE_TOOLS_SHARED_ROOT: join(root, "firm"),
    LOCALAPPDATA: join(root, "local"),
    APPDATA: join(root, "appdata"),
    PE_DEV_NO_REVIT: "1",
  };
  for (const key of [
    "PE_TOOLS_HOST_SERVICE_NAME",
    "PE_TOOLS_HOST_BASE_URL",
    "PE_TOOLS_FRONTEND_BASE_URL",
    "PE_SERVICE_LEASE_PATH",
    "PE_HOST_RUNTIME_ROOT",
    "PE_TEST_HOME_ROOT",
    "PE_CONTEXT",
    "T3CODE_PE_AGENT_SHELL",
  ])
    delete env[key];

  const recents = (
    rows: readonly (Partial<RecentDocument> & { title: string; year: number })[],
  ) => {
    mkdirSync(join(root, "home", "Revit"), { recursive: true });
    writeFileSync(
      join(root, "home", "Revit", "recents.json"),
      JSON.stringify(
        rows.map((row) => ({
          path: join(root, `${row.title}.rvt`),
          isCloud: false,
          region: null,
          projectGuid: null,
          modelGuid: null,
          savedYear: row.year,
          rank: 1,
          ...row,
        })),
      ),
    );
  };

  type Opened = Awaited<ReturnType<typeof openPage>> & {
    shot: (name: string) => Promise<void>;
    body: () => Promise<string>;
  };
  const run = async (check: (page: Opened) => Promise<void>) => {
    const began = performance.now();
    const { host, origin, output } = await startHost(
      new URL("../../apps/host/", import.meta.url),
      env,
      false,
    );
    let page: BrowserPage | undefined;
    let close = async () => {};
    const shot = async (file: string) => {
      const { data } = (await page!.send("Page.captureScreenshot", { format: "png" })) as {
        data: string;
      };
      writeFileSync(join(out, file), Buffer.from(data, "base64"));
    };
    const body = () => page!.evaluate(() => document.body?.innerText ?? "");
    try {
      log(`host up in ${Math.round(performance.now() - began)} ms`);
      const opened = await openPage(origin, join(root, "browser"));
      page = opened.page;
      close = () => opened.browser.close();
      await check({ ...opened, shot, body });
    } catch (error) {
      if (page) {
        await shot("failure.png").catch(() => {});
        log(await body().catch(String));
      }
      log(output().slice(-3000));
      throw error;
    } finally {
      await close().catch(() => {});
      if (host.connected) host.disconnect();
      await exited(host, 15_000).catch(() => stopOwned(host));
      rmSync(root, { recursive: true, force: true });
    }
  };
  return { root, sdk, recents, run };
}
