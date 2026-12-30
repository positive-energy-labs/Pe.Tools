import type { BrowserPage } from "@pe/browser";
import { startHostInstance, type HostInstancePaths } from "@pe/host/scripts/host-instance.ts";
import type { CapabilityRecent } from "@pe/host-contracts/agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeSdk, type SdkReply, type SdkWorld } from "../../isolated-home/fake-sdk.ts";
import type { Scope } from "../src/outcome.ts";
import { openPage } from "../src/page.ts";

export {
  openModel,
  openRevit,
  sessionCensus,
  type SdkWorld,
} from "../../isolated-home/fake-sdk.ts";
const start = "2026-12-24T09:00:00.000Z";
export const revitOf = (id: string, pid: number) => ({ id, pid, processStartUtc: start });
export const has = (page: BrowserPage, sel: string) => () =>
  page.evaluate((s) => !!document.querySelector(s), sel);
export const texts = (page: BrowserPage, sel: string) => () =>
  page.evaluate((s) => [...document.querySelectorAll<HTMLElement>(s)].map((e) => e.innerText), sel);

export function writeRecents(
  paths: HostInstancePaths,
  rows: readonly (Partial<CapabilityRecent> & { title: string; year: number })[],
) {
  mkdirSync(join(paths.home, "Revit"), { recursive: true });
  const def = { isCloud: false, region: null, projectGuid: null, modelGuid: null, rank: 1 };
  const list = rows.map((r) => ({
    ...def,
    path: join(paths.root, `${r.title}.rvt`),
    savedYear: r.year,
    ...r,
  }));
  writeFileSync(join(paths.home, "Revit", "recents.json"), JSON.stringify(list));
}

export const committedOp = (result: unknown, effectClass = "sessionMutating"): SdkReply => ({
  result: {
    productId: "Pe.Tools",
    verdict: "committed",
    effectKnowledge: "confirmed",
    responseAvailability: "available",
    admittedAtUtc: "2026-12-24T10:00:00.000Z",
    settledAtUtc: "2026-12-24T10:00:00.000Z",
    effectClass,
    result,
  },
});

export async function startSimulatedSdk(
  scope: Scope,
  seed: (paths: HostInstancePaths) => SdkWorld,
) {
  let sdk!: ReturnType<typeof fakeSdk>;
  const host = await startHostInstance({
    seed: (paths, env) => {
      sdk = fakeSdk(paths.root);
      env.PATH = sdk.path;
      env.APPDATA = join(paths.root, "appdata");
      sdk.say(seed(paths));
    },
  });
  scope.cleanup("the Host stops", host.stop);
  const ui = await openPage(`${host.url}/settings?desk=whole`, scope);
  return { host, sdk, ui, signal: scope.signal };
}
