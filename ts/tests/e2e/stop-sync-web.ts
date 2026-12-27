import assert from "node:assert/strict";
import { join } from "node:path";
import type { TrackedDocumentSummary } from "@pe/host-contracts/pe-revit-contract";
import { openModel, openRevit, sessionCensus, type SdkReply } from "../isolated-home/fake-sdk.ts";
import { log, press } from "./crossing-page.ts";
import { sdkWorld, until } from "./sdk-page.ts";

const {
  sdk,
  recents: writeRecents,
  run,
} = await sdkWorld(
  "stop-sync",
  process.env.STOP_SYNC_OUT ?? join(process.cwd(), "../.artifacts/stop-sync-web"),
);
const revit = { id: "sdk-stop", pid: 4242, processStartUtc: "2026-12-24T09:00:00.000Z" };
const cloudRevit = { ...revit, id: "sdk-cloud", pid: 4243 };
const frozenRevit = { ...revit, id: "sdk-frozen", pid: 4244 };
const doc = (name: string, over: Parameters<typeof openModel>[0] = {}): TrackedDocumentSummary =>
  openModel({
    key: `doc-${name}`,
    title: name,
    path: `/models/${name}.rvt`,
    isWorkshared: true,
    ...over,
  });
const held = (name: string, over: Record<string, unknown> = {}) => ({
  documentKeyId: `doc-${name}`,
  isWorkshared: true,
  isModified: false,
  hasUnsavedChanges: false,
  hasSavedNotSyncedChanges: false,
  isDetached: false,
  ownedElementCount: 0,
  borrowedElementIds: [],
  checkedOutWorksetIds: [],
  ...over,
});
const unsaveable: SdkReply = {
  error: {
    message:
      "session.unsaved-unsaveable: --unsaved keep cannot save 1 document(s); nothing was stopped: Tower openId open-Tower",
  },
};
const tower = doc("Tower");
const annex = doc("Annex", { isWorkshared: false });
const cloud = doc("Cloud tower", { isCloud: true });
const frozen = [doc("Icebox"), doc("Frozen annex", { isWorkshared: false, openSequence: 2 })];
const say = (towerHoldings: object | null) =>
  sdk.say({
    replies: {
      "session list": sessionCensus([
        openRevit(revit, [tower, annex]),
        openRevit(cloudRevit, [cloud]),
        openRevit(frozenRevit, frozen, { unresponsive: true }),
      ]),
      "doc list": { result: { documents: [tower, annex] } },
      "op:docs.holdings": towerHoldings
        ? {
            result: {
              requestId: "req-h",
              opName: "docs.holdings",
              productId: "Pe.Tools",
              verdict: "committed",
              effectKnowledge: "confirmed",
              responseAvailability: "available",
              admittedAtUtc: "2026-12-24T10:00:00.000Z",
              settledAtUtc: "2026-12-24T10:00:00.000Z",
              resultJson: JSON.stringify(towerHoldings),
            },
          }
        : { error: { message: "holdings unavailable" } },
      "session stop": unsaveable,
      "session reset": {
        result: {
          session: openRevit(frozenRevit, []),
          readyReceipts: [],
        },
      },
    },
  });
say(held("Tower", { hasSavedNotSyncedChanges: true, borrowedElementIds: [1, 2] }));

writeRecents([
  { title: "Riverside plant", year: 2026 },
  { title: "Old annex", year: 2024 },
]);

await run(async ({ page, errors, origin, shot, body }) => {
  let service = "";
  page.subscribe(({ method, params }) => {
    const sent = (params as { request?: { headers: Record<string, string> } }).request;
    if (method === "Network.requestWillBeSent")
      service ||= sent?.headers["x-pe-runtime-service"] ?? "";
  });
  await page.send("Network.enable");
  const popover = () =>
    page.evaluate(
      () => [...document.querySelectorAll<HTMLElement>(":popover-open")].at(-1)?.innerText ?? "",
    );
  const buttons = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("section button")].map((b) => b.getAttribute("aria-label")),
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
  await shot("0-desk-recents.png");
  assert(desk.some((row) => row.includes("Old annex")));

  await enter(revit.id);
  assert((await buttons()).includes("restart"), "a Revit that answers can restart");
  const stop = await open("stop", /save and stop/);
  await shot("1-stop.png");
  assert.match(stop, /Tower: saved here, not synced/);
  assert.match(stop, /Annex: unsaved edits/);
  assert.match(stop, /Stop never syncs/);
  assert.match(stop, /stop, discard edits/);
  await press(page, { role: "button", name: "save and stop" });
  await until("the blocked stop", async () =>
    /Revit is still open and nothing was lost\. Not saved: Tower/.test(await body()),
  );
  await shot("2-stop-refused.png");
  assert(sdk.asked().some((line) => /^session stop .*--unsaved keep/.test(line)));

  const sync = await open("sync", /Main riser/);
  await shot("3-sync-holdings.png");
  assert.match(sync, /edits saved on this PC and not synced yet/);
  assert.match(sync, /1 element you hold changed since the last sync/);
  assert.match(sync, /You also hold 1 element with no change/);
  assert.doesNotMatch(sync, /Unchanged duct/);

  say(held("Tower", { empty: true }));
  await enter(revit.id);
  await open("sync", /no edits that Revit reports/);
  await shot("4-sync-none.png");

  say(null);
  await enter(revit.id);
  await open("sync", /can’t show what this sync will publish/);
  await shot("5-sync-unread.png");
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
  await shot("6-stop-cloud.png");
  assert.match(cloudStop, /Cloud tower: unsaved edits/);
  assert.doesNotMatch(cloudStop, /save and stop/);

  await enter(frozenRevit.id);
  const force = await open("force stop", /force stop, discard edits/);
  await shot("7-force-stop.png");
  assert(!(await buttons()).includes("restart"), "no restart on a Revit that does not answer");
  assert.match(force, /Icebox: unknown whether synced/);
  assert.match(force, /Frozen annex: unsaved edits/);
  assert.doesNotMatch(force, /keep work|save and stop|sync cloud/);
  await press(page, { role: "button", name: "force stop, discard edits" });
  await until("the force stop to end", async () => /The request ended\./.test(await body()));
  await shot("8-force-stopped.png");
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

  const reset = await page.evaluate(
    async ({ input, service }) => {
      const response = await fetch("/pe/do", {
        method: "POST",
        headers: { "content-type": "application/json", ...service },
        body: JSON.stringify({ key: "op:instances.reset", input }),
      });
      return response.text();
    },
    {
      service: { "x-pe-runtime-service": service },
      input: {
        session: {
          selection: { id: frozenRevit.id },
          process: {
            pid: frozenRevit.pid,
            processStartUtc: frozenRevit.processStartUtc,
            executable: "Revit.exe",
          },
        },
        unsaved: "discard",
      },
    },
  );
  assert.match(reset, /"state":"succeeded"/, reset);
  assert.match(reset, /could not be confirmed/);
  assert(sdk.asked().some((line) => /^session reset .*--unsaved discard/.test(line)));

  assert.deepEqual(errors, [], "no page errors");
  log("Stop and Sync web PASS");
});
