import assert from "node:assert/strict";
import { join } from "node:path";
import { gestures } from "@pe/browser";
import {
  ERROR_CODES,
  DocsSaveInputSchema,
  type SessionStartResult,
  type SessionStopResult,
  type DocumentHoldings,
  type TrackedDocumentSummary,
} from "@pe/host-contracts/pe-revit-contract";
import { openModel, openRevit, sessionCensus } from "../isolated-home/fake-sdk.ts";
import { log } from "./crossing-page.ts";
import { sdkWorld, until } from "./sdk-page.ts";

const out = process.env.STOP_SYNC_OUT ?? join(process.cwd(), "../.artifacts/stop-sync-web");
const revit = { id: "sdk-stop", pid: 4242, processStartUtc: "2026-12-24T09:00:00.000Z" };
const annexRevit = { ...revit, id: "sdk-annex", pid: 4245 };
const cloudRevit = { ...revit, id: "sdk-cloud", pid: 4243 };
const frozenRevit = { ...revit, id: "sdk-frozen", pid: 4244 };
const tower = openModel({ isWorkshared: true });
const annex = openModel({ title: "Annex", path: "/models/Annex.rvt", key: "doc-annex" });
const cloud = openModel({
  title: "Cloud tower",
  path: null,
  key: "doc-cloud",
  isCloud: true,
  isWorkshared: true,
});
const { sdk, run, recents: writeRecents } = await sdkWorld("stop-sync", out);
const say = (
  session: typeof revit,
  model: TrackedDocumentSummary | null,
  changes: Partial<DocumentHoldings> | null,
) => {
  const facts: DocumentHoldings | null =
    model && changes
      ? {
          observedAtUtc: new Date().toISOString(),
          documentKeyId: model.key.id,
          isWorkshared: model.key.isWorkshared,
          isModified: false,
          hasUnsavedChanges: false,
          hasSavedNotSyncedChanges: false,
          isDetached: false,
          ownedElementCount: 0,
          borrowedElementIds: [],
          checkedOutWorksetIds: [],
          ...changes,
        }
      : null;
  sdk.say({
    replies: {
      "sessions.list": sessionCensus([openRevit(session, [], { unresponsive: !model })]),
      "docs.list": { result: { documents: model ? [model] : [] } },
      "op:docs.holdings": facts
        ? {
            result: {
              opName: "docs.holdings",
              productId: "Pe.Tools",
              verdict: "committed",
              effectClass: "readOnly",
              effectKnowledge: "confirmed",
              responseAvailability: "available",
              admittedAtUtc: facts.observedAtUtc,
              settledAtUtc: facts.observedAtUtc,
              result: facts,
            },
          }
        : { error: { message: "holdings unavailable" } },
      "op:docs.save": {
        error: { message: `${ERROR_CODES.CENTRAL_MODEL_GUARD}: Central unavailable` },
      },
      "session.stop": model
        ? {
            error: {
              message: `${ERROR_CODES.INVALID_REQUEST}: cannot save Tower, nothing was stopped`,
            },
          }
        : {
            result: {
              launchId: session.id,
              processStop: {
                wasAlive: true,
                exitedCleanly: false,
                killed: true,
                confirmedDead: true,
              },
              shutdownRequestedProducts: [],
              reconciledClaimCount: 0,
              startupDirectoryRetired: true,
              journalPath: "/tmp/j",
              unsavedPolicy: "discard",
              seatReleased: true,
            } satisfies SessionStopResult,
            waitMs: 1000,
          },
      "session.reset": {
        result: {
          session: {
            ...openRevit(frozenRevit),
            state: "ready",
            startupDirectory: "/tmp/start",
            journalPath: "/tmp/j",
            stateRoot: "/tmp/state",
            products: [],
          },
          readyReceipts: [],
          statuses: [],
          reusedExisting: false,
        } satisfies SessionStartResult,
      },
    },
  });
};
const calls = (method: string) =>
  sdk
    .calls()
    .filter((c) => c.method === method)
    .map((c) => c.params);
say(revit, tower, { hasSavedNotSyncedChanges: true, borrowedElementIds: [2, 1] });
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
  const activate = async (label: string, scope = ":popover-open") => {
    await until(`enabled ${label}`, () =>
      page.evaluate(
        ({ scope, label }) => {
          const button = document.querySelector<HTMLButtonElement>(
            `${scope} button[aria-label="${label}"]:not([aria-disabled=true]):enabled`,
          );
          button?.focus();
          return !!button && document.activeElement === button;
        },
        { scope, label },
      ),
    );
    await gestures(page).press("Enter");
  };
  const open = async (name: string, shown: RegExp) => {
    await activate(name, '[aria-label="Revit runtime"]');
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

  const held: string[] = [];
  let reload: "hold" | "fail" = "hold";
  const failRead = (requestId: string) =>
    page.send("Fetch.failRequest", { requestId, errorReason: "Failed" });
  const stopHolding = page.subscribe(({ method, params }) => {
    if (method !== "Fetch.requestPaused") return;
    const paused = params as { requestId: string; request: { postData?: string } };
    if (!paused.request.postData?.includes('"kind":"machine"'))
      void page.send("Fetch.continueRequest", { requestId: paused.requestId });
    else if (reload === "hold") held.push(paused.requestId);
    else void failRead(paused.requestId);
  });
  await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/pe/reads/value*" }] });
  await until("a machine reload held open", async () => held.length > 0);
  await open("stop", /save and stop/);
  await activate("cancel");
  reload = "fail";
  await Promise.all(held.map(failRead));
  await until("stop refused after a failed reload", () =>
    page.evaluate(
      () =>
        !!document.querySelector(
          '[aria-label="Revit runtime"] button[aria-label="stop"][aria-disabled=true]',
        ),
    ),
  );
  stopHolding();
  await page.send("Fetch.disable");
  await enter(revit.id);

  const stop = await open("stop", /save and stop/);
  await shot("1-stop.png");
  assert.match(stop, /Tower: saved here, not synced/);
  assert.match(stop, /Stop never syncs/);
  assert.match(stop, /stop, discard edits/);
  await activate("save and stop");
  await until("the blocked stop", async () =>
    (await body()).includes("cannot save Tower, nothing was stopped"),
  );
  await shot("2-stop-refused.png");
  assert.deepEqual(calls("session.stop"), [
    { launchId: revit.id, unsavedPolicy: "keep", force: false },
  ]);

  const sync = await open("sync", /You hold 2 borrowed elements/);
  await shot("3-sync-holdings.png");
  assert.match(sync, /edits saved on this PC and not synced yet/);
  assert.match(sync, /Element 1\s+Element 2/);
  assert.match(sync, /Held elements are not a full list of edits/);

  say(revit, tower, {});
  await enter(revit.id);
  await open("sync", /no edits that Revit reports/);
  await shot("4-sync-none.png");

  say(revit, tower, null);
  await enter(revit.id);
  await open("sync", /can’t show what this sync will publish/);
  await shot("5-sync-unread.png");
  await activate("sync with central");
  await until("an answered sync", async () => (await body()).includes("Not synced."));
  const saves = calls("ops.invoke").filter((p) => p?.opName === "docs.save");
  assert.equal(saves.length, 1);
  const save = DocsSaveInputSchema.parse(saves[0]?.input);
  assert.equal(save.documentKeyId, tower.key.id);
  assert.equal(save.mode, "sync-to-central");
  assert.equal(save.expectedFence?.openIncarnationId, tower.fence.openIncarnationId);
  say(annexRevit, annex, { hasUnsavedChanges: true, isModified: true });
  await enter(annexRevit.id);
  const localStop = await open("stop", /save and stop/);
  assert.match(localStop, /Annex: unsaved edits/);
  assert.doesNotMatch(localStop, /Annex: .*not synced/);
  say(cloudRevit, cloud, { hasUnsavedChanges: true, isModified: true });
  await enter(cloudRevit.id);
  const cloudStop = await open("stop", /can’t save an edited cloud model/);
  await shot("6-stop-cloud.png");
  assert.match(cloudStop, /Cloud tower: unsaved edits/);
  assert.doesNotMatch(cloudStop, /save and stop/);
  say(frozenRevit, null, null);
  await enter(frozenRevit.id);
  const force = await open("force stop", /force stop, discard edits/);
  await shot("7-force-stop.png");
  assert(!(await buttons()).includes("restart"), "no restart on a Revit that does not answer");
  assert.match(force, /open documents are unknown until it answers/);
  assert.match(force, /nothing can be saved/);
  assert.doesNotMatch(force, /keep work|save and stop|sync cloud/);
  let outdated = "";
  let ended = false;
  page.subscribe(({ method, params }) => {
    const { requestId, data } = params as { requestId: string; data?: string };
    if (method === "Network.eventSourceMessageReceived") {
      ended ||= !!data?.includes('"key":"instances.stop","state":"succeeded"');
    } else if (method === "Fetch.requestPaused") {
      if (outdated) void page.send("Fetch.continueRequest", { requestId });
      else outdated = requestId;
    }
  });
  await page.send("Fetch.enable", {
    patterns: [{ urlPattern: "*/actions\\?id=*", requestStage: "Response" }],
  });
  await activate("force stop, discard edits");
  await until("a receipt read while the stop still runs", async () => !!outdated && !ended);
  await until("the page to hear that the stop ended", async () => ended);
  await page.send("Fetch.continueRequest", { requestId: outdated }).catch(() => {});
  await until("the force stop to end", async () => /The request ended\./.test(await body()));
  await page.send("Fetch.disable");
  await shot("8-force-stopped.png");
  assert.deepEqual(calls("session.stop").slice(1), [
    { launchId: frozenRevit.id, unsavedPolicy: "discard", force: true },
  ]);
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
  assert.deepEqual(calls("session.reset"), [
    { launchId: frozenRevit.id, unsavedPolicy: "discard" },
  ]);
  assert.deepEqual(errors, [], "no page errors");
});
log("Stop and Sync web PASS");
