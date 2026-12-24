import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserPage } from "@pe/browser";
import type { DocumentInfo, DocumentLineageEvent } from "@pe/host-contracts/pe-revit-contract";
import { fakeSdk, openRevit, sessionCensus, type SdkReply } from "../isolated-home/fake-sdk.ts";
import { log, openPage, press, startHost, until as untilFor } from "./crossing-page.ts";
import { exited, stopOwned } from "./owned-runtime.ts";

const OUT = process.env.STOP_SYNC_OUT ?? join(process.cwd(), "../.artifacts/stop-sync-web");
mkdirSync(OUT, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "pe-stop-sync-"));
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

const until = <T>(what: string, check: () => Promise<T | undefined | false>) =>
  untilFor(what, check, 20_000);
const shot = async (page: BrowserPage, out: string, name: string) => {
  const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
    data: string;
  };
  writeFileSync(join(out, name), Buffer.from(data, "base64"));
};
const revit = { id: "sdk-stop", pid: 4242, processStartUtc: "2026-12-24T09:00:00.000Z" };
const cloudRevit = { ...revit, id: "sdk-cloud", pid: 4243 };
const frozenRevit = { ...revit, id: "sdk-frozen", pid: 4244 };
const doc = (name: string, over: Partial<DocumentInfo> = {}): DocumentInfo => ({
  centralFreshnessAtObservation: null,
  centralPath: "/central.rvt",
  changeRevision: 1,
  fence: { incarnationId: "inc-1", keyEpoch: 1, openId: `open-${name}` },
  hosts: null,
  isActive: false,
  isCloud: false,
  isDetached: false,
  isFamily: false,
  isWorkshared: true,
  key: `doc-${name}` as DocumentInfo["key"],
  kind: "project",
  modelGuid: null,
  observedAtUtc: "2026-12-24T10:00:00.000Z",
  openId: `open-${name}`,
  path: `/models/${name}.rvt`,
  persistence: null,
  projectGuid: null,
  region: null,
  source: `doc-${name}` as DocumentInfo["source"],
  stamp: { isModified: false, saves: 1 },
  supportedActions: null,
  title: name,
  window: null,
  ...over,
});
const held = (name: string, over: object = {}) => ({
  openId: `open-${name}`,
  title: name,
  holdings: {
    elements: [],
    empty: false,
    savedNotSynced: false,
    unsaved: false,
    worksets: [],
    workshared: true,
    ...over,
  },
});
const element = (id: number, name: string, changedSinceSync: boolean | null) => ({
  category: "Ducts",
  changedSinceSync,
  id,
  name,
  requesters: [],
});
const unsaveable: SdkReply = {
  exitCode: 3,
  diagnostics: [
    {
      code: "session.unsaved-unsaveable",
      detail:
        "--unsaved keep cannot save 1 document(s); nothing was stopped: Tower openId open-Tower: save ended 'refused' [doc.save-needs-local-file]",
    },
  ],
  result: {
    id: revit.id,
    state: "refused",
    phase: "blocked",
    legs: [{ name: "save", state: "refused", detail: "Tower" }],
  },
};
const tower = doc("Tower");
const annex = doc("Annex", { isWorkshared: false, stamp: { isModified: true, saves: 1 } });
const cloud = doc("Cloud tower", { isCloud: true, stamp: { isModified: true, saves: 1 } });
const frozen = [doc("Icebox"), { ...annex, title: "Frozen annex", openId: "open-frozen" }];
const detached: DocumentLineageEvent = {
  fromFence: null,
  fromKey: "doc-Source" as DocumentInfo["key"] & string,
  incarnationId: "inc-1",
  kind: "detach",
  lineageId: "lineage-1",
  seq: 1,
  toFence: { incarnationId: "inc-1", keyEpoch: 1, openId: "open-Detached" },
  toKey: "doc-Detached" as DocumentInfo["key"] & string,
};
const say = (towerHoldings: object | null) =>
  sdk.say({
    replies: {
      "session list": sessionCensus([
        openRevit(revit, [tower, annex], { bridge: { lineage: [detached] } }),
        openRevit(cloudRevit, [cloud]),
        openRevit(frozenRevit, frozen, { bridge: { unresponsive: true } }),
      ]),
      [`doc list --holdings ${revit.pid}`]: towerHoldings
        ? {
            result: {
              state: "ok",
              documents: [towerHoldings, held("Annex", { unsaved: true, workshared: false })],
            },
          }
        : { exitCode: 1, result: { state: "failed", documents: null } },
      [`doc list --holdings ${cloudRevit.pid}`]: {
        result: { state: "ok", documents: [held("Cloud tower", { unsaved: true })] },
      },
      "session stop": unsaveable,
      [`session stop ${frozenRevit.id}`]: {
        result: { id: frozenRevit.id, state: "ok", phase: "stopped", legs: [] },
      },
    },
  });
say(
  held("Tower", {
    savedNotSynced: true,
    elements: [element(1, "Unchanged duct", false), element(2, "Main riser", true)],
  }),
);

const recent = (title: string, year: number) => ({
  title,
  path: join(root, `${title}.rvt`),
  isCloud: false,
  region: null,
  projectGuid: null,
  modelGuid: null,
  year,
  savedYear: year,
  rank: 1,
});
mkdirSync(join(root, "home", "Revit"), { recursive: true });
writeFileSync(
  join(root, "home", "Revit", "recents.json"),
  JSON.stringify([recent("Riverside plant", 2026), recent("Old annex", 2024)]),
);

const began = performance.now();
const { host, origin, output } = await startHost(
  new URL("../../apps/host/", import.meta.url),
  env,
  false,
);
let opened: Awaited<ReturnType<typeof openPage>> | undefined;
try {
  log(`host up in ${Math.round(performance.now() - began)} ms`);
  opened = await openPage(origin, join(root, "browser"));
  const { page, errors } = opened;
  const body = () => page.evaluate(() => document.body?.innerText ?? "");
  const popover = () =>
    page.evaluate(
      () => [...document.querySelectorAll<HTMLElement>(":popover-open")].at(-1)?.innerText ?? "",
    );
  const enter = async (session: string) => {
    await page.send("Page.navigate", {
      url: `${origin}/settings?section=revit&session=${session}`,
    });
    await until(session, async () => {
      const text = await body();
      return text.includes(`${session}\npid`) && !(await popover()) && text;
    });
  };
  const open = async (name: string, shown: RegExp) => {
    await press(page, { role: "button", name });
    return until(`${name} popover saying ${shown}`, async () => {
      const text = await popover();
      return shown.test(text) && text;
    });
  };

  await page.send("Page.navigate", { url: `${origin}/settings?desk=whole` });
  const recents = () =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("[data-desk-recent]")].map((row) => row.innerText),
    );
  const desk = await until("the Desk's recent models", async () => {
    const rows = await recents();
    return rows.some((row) => row.includes("Riverside plant")) && rows;
  });
  await shot(page, OUT, "0-desk-recents.png");
  assert(desk.some((row) => row.includes("Old annex")));

  await enter(revit.id);
  const stop = await open("stop", /save and stop/);
  await shot(page, OUT, "1-stop.png");
  assert.match(stop, /Tower: saved here, not synced/);
  assert.match(stop, /Annex: unsaved edits/);
  assert.match(stop, /Stop never syncs/);
  assert.match(stop, /stop, discard edits/);
  await press(page, { role: "button", name: "save and stop" });
  await until("the blocked stop", async () =>
    /Revit is still open and nothing was lost\. Not saved: Tower/.test(await body()),
  );
  await shot(page, OUT, "2-stop-refused.png");
  assert(sdk.asked().some((line) => /^session stop .*--unsaved keep/.test(line)));

  const sync = await open("sync", /Main riser/);
  await shot(page, OUT, "3-sync-holdings.png");
  assert.match(sync, /edits saved on this PC and not synced yet/);
  assert.match(sync, /1 element you hold changed since the last sync/);
  assert.match(sync, /You also hold 1 element with no change/);
  assert.doesNotMatch(sync, /Unchanged duct/);

  say(held("Tower", { empty: true }));
  await enter(revit.id);
  await open("sync", /no edits that Revit reports/);
  await shot(page, OUT, "4-sync-none.png");

  say(null);
  await enter(revit.id);
  await open("sync", /can’t show what this sync will publish/);
  await shot(page, OUT, "5-sync-unread.png");
  const inert = await page.evaluate(
    () =>
      [...document.querySelectorAll(":popover-open button")]
        .find((button) => button.textContent?.includes("sync with central"))
        ?.getAttribute("aria-disabled") === "true",
  );
  assert.equal(inert, false, "an unread holdings answer never blocks a sync");
  await press(page, { role: "button", name: "sync with central" });
  await until("an answered sync", async () => /Not synced\./.test(await body()));

  await enter(cloudRevit.id);
  const cloudStop = await open("stop", /can’t save an edited cloud model/);
  await shot(page, OUT, "6-stop-cloud.png");
  assert.match(cloudStop, /Cloud tower: unsaved edits/);
  assert.doesNotMatch(cloudStop, /save and stop/);

  await enter(frozenRevit.id);
  const force = await open("force stop", /force stop, discard edits/);
  await shot(page, OUT, "7-force-stop.png");
  assert.match(force, /Icebox: unknown whether synced/);
  assert.match(force, /Frozen annex: unsaved edits/);
  assert.doesNotMatch(force, /keep work|save and stop|sync cloud/);
  await press(page, { role: "button", name: "force stop, discard edits" });
  await until("the force stop to end", async () => /The request ended\./.test(await body()));
  await shot(page, OUT, "8-force-stopped.png");
  assert(
    sdk
      .asked()
      .some(
        (line) =>
          /^session stop .*--force/.test(line) &&
          line.includes(frozenRevit.id) &&
          line.includes("--unsaved discard"),
      ),
  );

  assert.deepEqual(errors, [], "no page errors");
  log("Stop and Sync web PASS");
} catch (error) {
  if (opened) {
    await shot(opened.page, OUT, "failure.png").catch(() => {});
    log(await opened.page.evaluate(() => document.body?.innerText ?? "").catch(String));
  }
  log(output().slice(-3000));
  throw error;
} finally {
  await opened?.browser.close().catch(() => {});
  if (host.connected) host.disconnect();
  await exited(host, 15_000).catch(() => stopOwned(host));
  rmSync(root, { recursive: true, force: true });
}
