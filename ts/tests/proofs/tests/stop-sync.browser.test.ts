import {
  DocsSaveInputSchema,
  ERROR_CODES,
  type DocumentHoldings,
  type TrackedDocumentSummary,
} from "@pe/host-contracts/pe-revit-contract";
import { expect, test } from "vite-plus/test";
import { proofHost } from "../src/host.ts";
import { prove } from "../src/outcome.ts";
import * as sim from "./simulated-sdk.ts";

const revit = sim.revitOf("sdk-stop", 4242);
const frozenRevit = sim.revitOf("sdk-frozen", 4244);
const tower = sim.openModel({ isWorkshared: true });
const err = (message: string) => ({ error: { message } });
const emptyHoldings = {
  isModified: false,
  hasUnsavedChanges: false,
  hasSavedNotSyncedChanges: false,
  isDetached: false,
  ownedElementCount: 0,
  borrowedElementIds: [] as number[],
  checkedOutWorksetIds: [] as number[],
};

function world(
  session: typeof revit,
  model: TrackedDocumentSummary | null,
  changes: Partial<DocumentHoldings> | null,
): sim.SdkWorld {
  const facts =
    model && changes
      ? {
          observedAtUtc: new Date().toISOString(),
          documentKeyId: model.key.id,
          isWorkshared: model.key.isWorkshared,
          ...emptyHoldings,
          ...changes,
        }
      : null;
  const stopped = {
    launchId: session.id,
    processStop: { wasAlive: true, exitedCleanly: false, killed: true, confirmedDead: true },
    shutdownRequestedProducts: [],
    reconciledClaimCount: 0,
    startupDirectoryRetired: true,
    journalPath: "/tmp/j",
    unsavedPolicy: "discard" as const,
    seatReleased: true,
  };
  const reset = {
    session: {
      ...sim.openRevit(frozenRevit),
      state: "ready",
      startupDirectory: "/tmp/start",
      journalPath: "/tmp/j",
      stateRoot: "/tmp/state",
      products: [],
    },
    readyReceipts: [],
    statuses: [],
    stopped,
    reopenedDocuments: [],
    documentsNotReopened: [],
  };
  return {
    replies: {
      "sessions.list": sim.sessionCensus([sim.openRevit(session, [], { unresponsive: !model })]),
      "docs.list": { result: { documents: model ? [model] : [] } },
      "op:docs.holdings": facts ? sim.committedOp(facts, "readOnly") : err("holdings unavailable"),
      "op:docs.save": err(`${ERROR_CODES.CENTRAL_MODEL_GUARD}: Central unavailable`),
      "session.stop": model
        ? err(`${ERROR_CODES.INVALID_REQUEST}: cannot save Tower, nothing was stopped`)
        : { result: stopped, waitMs: 1000 },
      "session.reset": { result: reset },
    },
  };
}

test(
  "stop, sync, and reset on a simulated SDK",
  prove(
    (scope) =>
      sim.startSimulatedSdk(scope, (paths) => {
        sim.writeRecents(paths, [
          { title: "Riverside plant", year: 2026 },
          { title: "Old annex", year: 2024 },
        ]);
        return world(revit, tower, { hasSavedNotSyncedChanges: true, borrowedElementIds: [2, 1] });
      }),
    async ({ host, sdk, signal, ui }) => {
      const { page } = ui;
      const calls = (m: string) => sdk.calls().flatMap((c) => (c.method === m ? [c.params] : []));
      const popover = () =>
        sim
          .texts(page, ":popover-open")()
          .then((rows) => rows.at(-1) ?? "");
      const buttons = () =>
        page.evaluate(() =>
          [...document.querySelectorAll("section button")].map((b) => b.getAttribute("aria-label")),
        );
      const enter = async (s: string) => {
        await page.send("Page.navigate", {
          url: `${host.url}/settings?section=revit&session=${s}`,
        });
        await expect
          .poll(
            async () =>
              (await page.evaluate(() => new URL(location.href).searchParams.has("place"))) &&
              (await ui.text()).includes(`${s} pid`) &&
              !(await popover()),
          )
          .toBe(true);
      };
      const switchTo = async (
        s: typeof revit,
        m: TrackedDocumentSummary | null,
        c: Partial<DocumentHoldings> | null,
      ) => {
        sdk.say(world(s, m, c));
        await enter(s.id);
      };
      const open = async (name: string, ...shown: RegExp[]) => {
        await ui.click(`[aria-label="Revit runtime"] button[aria-label="${name}"]`);
        let text = "";
        await expect
          .poll(async () => {
            text = await popover();
            return shown.filter((pattern) => !pattern.test(text));
          })
          .toEqual([]);
        return text;
      };
      const press = (label: string) => ui.click(`:popover-open button[aria-label="${label}"]`);
      const recents = sim.texts(page, "[data-desk-recent]");
      await expect.poll(() => recents().then((r) => r.join("\n"))).toContain("Riverside plant");
      expect((await recents()).join("\n")).toContain("Old annex");
      await enter(revit.id);
      expect(await buttons()).toContain("restart");
      const held: string[] = [];
      let reload: "hold" | "fail" = "hold";
      const failRead = (requestId: string) =>
        page.send("Fetch.failRequest", { requestId, errorReason: "Failed" });
      const stopHolding = page.subscribe(({ method, params }) => {
        if (method !== "Fetch.requestPaused") return;
        const p = params as { requestId: string; request: { postData?: string } };
        if (!p.request.postData?.includes('"kind":"machine"'))
          void page.send("Fetch.continueRequest", { requestId: p.requestId });
        else if (reload === "hold") held.push(p.requestId);
        else void failRead(p.requestId);
      });
      await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/pe/reads/value*" }] });
      await expect.poll(() => held.length).toBeGreaterThan(0);
      await open("stop", /save and stop/);
      await press("cancel");
      reload = "fail";
      await Promise.all(held.map(failRead));
      await expect
        .poll(
          sim.has(
            page,
            '[aria-label="Revit runtime"] button[aria-label="stop"][aria-disabled=true]',
          ),
        )
        .toBe(true);
      stopHolding();
      await page.send("Fetch.disable");
      await enter(revit.id);
      await open(
        "stop",
        /save and stop/,
        /Tower: saved here, not synced/,
        /Stop never syncs/,
        /stop, discard edits/,
      );
      await press("save and stop");
      await expect.poll(ui.text).toContain("cannot save Tower, nothing was stopped");
      expect(calls("session.stop")).toEqual([
        { launchId: revit.id, unsavedPolicy: "keep", force: false },
      ]);
      await open(
        "sync",
        /You hold 2 borrowed elements/,
        /edits saved on this PC and not synced yet/,
        /Element 1\s+Element 2/,
        /Held elements are not a full list of edits/,
      );
      await switchTo(revit, tower, {});
      await open("sync", /no edits that Revit reports/);
      await switchTo(revit, tower, null);
      await open("sync", /can’t show what this sync will publish/);
      await press("sync with central");
      await expect.poll(ui.text).toContain("Not synced.");
      const saves = calls("ops.invoke").filter((p) => p?.opName === "docs.save");
      expect(saves).toHaveLength(1);
      expect(DocsSaveInputSchema.parse(saves[0]?.input)).toMatchObject({
        documentKeyId: tower.key.id,
        mode: "sync-to-central",
        expectedFence: { openIncarnationId: tower.fence.openIncarnationId },
      });
      const dirty = { hasUnsavedChanges: true, isModified: true };
      await switchTo(
        sim.revitOf("sdk-annex", 4245),
        sim.openModel({ title: "Annex", path: "/models/Annex.rvt", key: "doc-annex" }),
        dirty,
      );
      expect(await open("stop", /save and stop/, /Annex: unsaved edits/)).not.toMatch(
        /Annex: .*not synced/,
      );
      await switchTo(
        sim.revitOf("sdk-cloud", 4243),
        sim.openModel({
          title: "Cloud tower",
          path: null,
          key: "doc-cloud",
          isCloud: true,
          isWorkshared: true,
        }),
        dirty,
      );
      expect(
        await open("stop", /can’t save an edited cloud model/, /Cloud tower: unsaved edits/),
      ).not.toMatch(/save and stop/);
      await switchTo(frozenRevit, null, null);
      const force = await open(
        "force stop",
        /force stop, discard edits/,
        /open documents are unknown until it answers/,
        /nothing can be saved/,
      );
      expect(await buttons()).not.toContain("restart");
      expect(force).not.toMatch(/keep work|save and stop|sync cloud/);
      let outdated = "";
      let ended = false;
      await page.send("Network.enable");
      page.subscribe(({ method, params }) => {
        const { requestId, data } = params as { requestId: string; data?: string };
        if (method === "Network.eventSourceMessageReceived")
          ended ||= !!data?.includes('"key":"instances.stop","state":"succeeded"');
        else if (method === "Fetch.requestPaused")
          outdated
            ? void page.send("Fetch.continueRequest", { requestId })
            : (outdated = requestId);
      });
      await page.send("Fetch.enable", {
        patterns: [{ urlPattern: "*/actions\\?id=*", requestStage: "Response" }],
      });
      await press("force stop, discard edits");
      await expect.poll(() => !!outdated && !ended).toBe(true);
      await expect.poll(() => ended).toBe(true);
      await page.send("Fetch.continueRequest", { requestId: outdated }).catch(() => {});
      await expect.poll(ui.text).toMatch(/The request ended\./);
      await page.send("Fetch.disable");
      expect(calls("session.stop").slice(1)).toEqual([
        { launchId: frozenRevit.id, unsavedPolicy: "discard", force: true },
      ]);
      const proc = {
        pid: frozenRevit.pid,
        processStartUtc: frozenRevit.processStartUtc,
        executable: "Revit.exe",
      };
      const reset = await proofHost(host, signal).run("instances.reset", {
        session: { selection: { id: frozenRevit.id }, process: proc },
        unsaved: "discard",
      });
      expect(JSON.stringify(reset)).toMatch(/could not be confirmed/);
      expect(calls("session.reset")).toEqual([
        { launchId: frozenRevit.id, unsavedPolicy: "discard" },
      ]);
    },
  ),
);

test(
  "sync panel keeps its place during a background refresh and closes when the document or Revit changes",
  prove(
    (scope) =>
      sim.startSimulatedSdk(scope, (paths) => {
        sim.writeRecents(paths, [{ title: "Riverside plant", year: 2026 }]);
        return world(revit, tower, null);
      }),
    async ({ host, sdk, ui }) => {
      const { page } = ui;
      const popover = () =>
        sim
          .texts(page, ":popover-open")()
          .then((rows) => rows.at(-1) ?? "");
      const hasCommit = sim.has(page, ':popover-open button[aria-label="sync with central"]');
      const commitY = () =>
        page.evaluate(() => {
          const el = document.querySelector(':popover-open button[aria-label="sync with central"]');
          return el ? el.getBoundingClientRect().y : null;
        });
      await page.send("Page.navigate", {
        url: `${host.url}/settings?section=revit&session=${revit.id}`,
      });
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => new URL(location.href).searchParams.has("place"))) &&
            (await ui.text()).includes(`${revit.id} pid`),
        )
        .toBe(true);

      await ui.click('[aria-label="Revit runtime"] button[aria-label="sync"]');
      await expect.poll(popover).toMatch(/can’t show what this sync will publish/);
      await page.evaluate(async () => {
        const pop = document.querySelector('[data-slot="popover-content"]:popover-open');
        if (pop) await Promise.all(pop.getAnimations().map((a) => a.finished));
        return true;
      });
      const beforeY = await commitY();
      expect(beforeY).not.toBeNull();

      const held: string[] = [];
      const stopHolding = page.subscribe(({ method, params }) => {
        if (method !== "Fetch.requestPaused") return;
        const p = params as { requestId: string; request: { postData?: string } };
        if (p.request.postData?.includes('"read":"holdings"')) held.push(p.requestId);
        else void page.send("Fetch.continueRequest", { requestId: p.requestId });
      });
      await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/pe/reads/value*" }] });
      await expect.poll(() => held.length).toBeGreaterThan(0);

      expect(await popover()).toMatch(/can’t show what this sync will publish/);
      expect(await popover()).not.toMatch(/Reading what this sync will publish/);
      expect(Math.abs((await commitY())! - beforeY!)).toBeLessThan(1);

      await ui.click(':popover-open button[aria-label="sync with central"]');
      await expect.poll(ui.text).toContain("Not synced.");
      expect(
        sdk.calls().filter((c) => c.method === "ops.invoke" && c.params?.opName === "docs.save"),
      ).toHaveLength(1);
      stopHolding();
      await Promise.all(
        held.map((requestId) => page.send("Fetch.continueRequest", { requestId }).catch(() => {})),
      );
      await page.send("Fetch.disable");

      await ui.click('[aria-label="Revit runtime"] button[aria-label="sync"]');
      await expect.poll(hasCommit).toBe(true);
      sdk.say(world(revit, sim.openModel({ isWorkshared: true, openSequence: 2 }), null));
      await expect.poll(hasCommit).toBe(false);

      await ui.click('[aria-label="Revit runtime"] button[aria-label="sync"]');
      await expect.poll(hasCommit).toBe(true);
      sdk.say(
        world(
          revit,
          sim.openModel({
            title: "Annex",
            path: "/models/Annex.rvt",
            key: "doc-annex",
            isWorkshared: true,
          }),
          null,
        ),
      );
      await expect.poll(hasCommit).toBe(false);

      await ui.click('[aria-label="Revit runtime"] button[aria-label="sync"]');
      await expect.poll(hasCommit).toBe(true);
      sdk.say(
        world(
          sim.revitOf("sdk-other", 4246),
          sim.openModel({
            title: "Annex",
            path: "/models/Annex.rvt",
            key: "doc-annex",
            isWorkshared: true,
          }),
          null,
        ),
      );
      await expect.poll(hasCommit).toBe(false);
    },
  ),
);
