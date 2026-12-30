import { openBrowser } from "@pe/browser";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import {
  fakeSdk,
  openModel,
  openRevit,
  sessionCensus,
  type SdkReply,
} from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import {
  bootHost,
  DOC_FENCE,
  DOC_KEY,
  jsonReply,
  makeSessionRef,
  SDK_SESSION_ID,
  SESSION_ID,
} from "./action-host.ts";

const { process: revit } = makeSessionRef();
const session = openRevit(
  {
    id: SDK_SESSION_ID,
    pid: revit.id,
    processStartUtc: new Date(revit.startUtcUnixMs).toISOString(),
  },
  [],
);
const census = sessionCensus([session]);
const working: Record<string, SdkReply> = {
  "session list": census,
  "doc list": { result: { documents: [] } },
  "session dialogs": { result: { pid: revit.id, elevatedWindowRefused: false, dialogs: [] } },
  "op:cloud.list_recent": { result: { entries: [] } },
};

type Page = Awaited<ReturnType<typeof openPage>>["page"];
async function openPage(replies: Record<string, SdkReply>, path: string) {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  const sdk = fakeSdk(mkdtempSync(join(tmpdir(), "pe-desk-revit-")));
  sdk.say({ replies: { ...working, ...replies } });
  const path0 = process.env.PATH;
  process.env.PATH = sdk.path;
  onTestFinished(() => void (process.env.PATH = path0));
  const host = await bootHost({
    webRoot: webClient,
    exchange: () => jsonReply({ verdict: "failed", code: "Unavailable", detail: "stand-in" }, 409),
    revitState: () => ({ kind: "machine" }),
  });
  onTestFinished(() => host.close());
  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Page.navigate", { url: `${host.baseUrl}${path}` });
  return { page, host, sdk };
}
const deskText = (page: Page) =>
  page.evaluate(() => document.querySelector<HTMLElement>("[data-desk-whole]")?.innerText ?? "");
const FAILED = "Settings can’t connect. Check that Tools is running.";
const verbsAt = (page: Page, row: string) =>
  page.evaluate(
    (id) =>
      [...document.querySelectorAll(`[data-desk-revit][data-row="${id}"] button`)].map(
        (button) => button.ariaLabel,
      ),
    row,
  );

test("Chromium: the Desk's Revit row has the restart and stop buttons, and Settings opens the Desk at that row", async () => {
  const { page } = await openPage({}, "/settings?desk=whole");
  const row = () =>
    page.evaluate(() => {
      const found = document.querySelector<HTMLElement>("[data-desk-revit]");
      return {
        id: found?.dataset.row ?? null,
        verbs: [...(found?.querySelectorAll("button") ?? [])].map((b) => b.ariaLabel),
      };
    });
  await expect.poll(row).toEqual({ id: SESSION_ID, verbs: ["restart", "stop"] });

  const url = await page.evaluate(() => location.origin);
  await page.send("Page.navigate", {
    url: `${url}/settings?section=revit&session=${SDK_SESSION_ID}`,
  });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const door = [...document.querySelectorAll("button")].find(
          (b) => b.ariaLabel === "Show the desk" || b.textContent === "Show the desk",
        );
        door?.click();
        return !!door;
      }),
    )
    .toBe(true);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.activeElement?.closest<HTMLElement>("[data-desk-revit]")?.dataset.row ?? null,
      ),
    )
    .toBe(SESSION_ID);
});

test("Chromium: user-owned Revit shows its model but cannot sync through the Desk", async () => {
  const { page } = await openPage(
    {
      "session list": sessionCensus([{ ...session, custody: "user_owned" }]),
      "doc list": {
        result: { documents: [openModel({ title: "Pump room", isWorkshared: true })] },
      },
    },
    "/settings?desk=whole",
  );
  await expect.poll(() => deskText(page)).toContain("Pump room");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.querySelector('[data-desk-revit] button[aria-label="sync"]')?.ariaDisabled ??
          null,
      ),
    )
    .toBe("true");
});

test("Chromium: the Desk says which reading failed instead of leaving its lists out", async () => {
  const failed = (detail: string): SdkReply => ({
    error: { message: detail },
  });
  const { page } = await openPage(
    {
      "session list": failed("no census"),
      "op:cloud.list_recent": failed("no recents"),
    },
    "/settings?desk=whole",
  );
  const desk = () => deskText(page);
  for (const line of [
    "Tools couldn’t check for open Revit windows.",
    "Tools couldn’t check for installed Revit years.",
    "Tools couldn’t read recent models.",
  ])
    await expect.poll(desk).toContain(line);
  expect(await desk()).not.toContain("Settings can’t connect");
});

const slow = { "session list": { ...census, waitMs: 6_000 } };

test("Chromium: a first census that takes over two seconds is loading, then the row gets its buttons", async () => {
  const { page } = await openPage(slow, "/settings?desk=whole");
  const said = new Set<boolean>();
  await expect
    .poll(async () => {
      said.add(await page.evaluate((text) => !!document.body?.textContent?.includes(text), FAILED));
      return verbsAt(page, SESSION_ID);
    })
    .toEqual(["restart", "stop"]);
  expect([...said]).toEqual([false]);
}, 60_000);

test("Chromium: a census ended by an inventory that cannot commit is a failure on the Desk", async () => {
  const { page, host } = await openPage(slow, "/settings?desk=whole");
  await expect.poll(() => deskText(page)).toContain("Revit 2026");
  expect(await deskText(page)).not.toContain(FAILED);
  await host.sendFrame(({ documents }) => ({
    documents,
    lineage: [
      {
        kind: "save-as",
        lineageId: "lineage-gap",
        seq: 5,
        incarnationId: DOC_FENCE.incarnationId,
        fromKey: DOC_KEY,
        toKey: `${DOC_KEY}-copy`,
        fromFence: DOC_FENCE,
        toFence: { ...DOC_FENCE, keyEpoch: 2 },
      },
    ],
  }));
  await expect.poll(() => deskText(page)).toContain(FAILED);
  expect(await page.evaluate(() => document.body.textContent)).toContain(
    "Could not commit document inventory",
  );
}, 60_000);

test("Chromium: with two Revits connected, each Desk row stops its own Revit", async () => {
  const other = { sessionId: "revit-other-session", id: "sdk-other", pid: revit.id + 1 };
  const processStartUtc = new Date(revit.startUtcUnixMs + 60_000).toISOString();
  const { page, host } = await openPage(
    {
      "session list": sessionCensus([
        openRevit({ id: other.id, pid: other.pid, processStartUtc }, []),
        session,
      ]),
    },
    "/settings?desk=whole",
  );
  await host.setSessions([
    makeSessionRef(),
    {
      ...makeSessionRef(),
      sessionId: other.sessionId,
      sdkSessionId: other.id,
      process: { id: other.pid, startUtcUnixMs: Date.parse(processStartUtc), instanceId: "other" },
    },
  ]);
  for (const [row, pid] of [
    [SESSION_ID, revit.id],
    [other.sessionId, other.pid],
  ] as const) {
    await expect.poll(() => verbsAt(page, row)).toEqual(["restart", "stop"]);
    await page.evaluate((id) => {
      const buttons = document.querySelectorAll<HTMLElement>(
        `[data-desk-revit][data-row="${id}"] button`,
      );
      buttons[1]?.click();
      return null;
    }, row);
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>(":popover-open")]
            .map((open) => open.innerText)
            .join(),
        ),
      )
      .toContain(`pid ${pid}`);
  }
}, 60_000);

const clickIn = (page: Page, scope: string, label: string) =>
  page.evaluate(
    (within, name) => {
      const found = [...document.querySelectorAll<HTMLElement>(`${within} button`)].find(
        (button) => (button.ariaLabel ?? button.textContent) === name,
      );
      found?.click();
      return !!found;
    },
    scope,
    label,
  );
const hintOf = (page: Page, label: string) =>
  page.evaluate((name) => {
    const button = [...document.querySelectorAll("[data-desk-verbs] button")].find(
      (each) => each.ariaLabel === name,
    );
    const hint = button?.getAttribute("interestfor");
    return (hint && document.getElementById(hint)?.textContent?.trim()) || null;
  }, label);
const blockedVerbs = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-desk-verbs] > button, [data-desk-verbs] [aria-pressed]")]
      .filter((button) => button.ariaDisabled === "true")
      .map((button) => button.ariaLabel),
  );

test("Chromium: a Desk row keeps stop and restart while a newer reading is on its way", async () => {
  const { page, host, sdk } = await openPage({}, "/settings?desk=whole");
  await expect.poll(() => verbsAt(page, SESSION_ID)).toEqual(["restart", "stop"]);
  await expect.poll(() => blockedVerbs(page)).toEqual([]);
  sdk.say({ replies: { ...working, ...slow } });
  await host.setSessions([
    makeSessionRef(),
    {
      ...makeSessionRef(),
      sessionId: "revit-late-session",
      sdkSessionId: "sdk-late",
      process: { id: revit.id + 1, startUtcUnixMs: revit.startUtcUnixMs, instanceId: "late" },
    },
  ]);
  const seen = new Set<string>();
  const readBy = Date.now() + slow["session list"].waitMs + 1_000;
  while (Date.now() < readBy) {
    seen.add(JSON.stringify([await verbsAt(page, SESSION_ID), await blockedVerbs(page)]));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect([...seen]).toEqual([JSON.stringify([["restart", "stop"], []])]);
}, 60_000);

test("Chromium: a force stop of a Revit that answers again is refused, and the Desk then offers the ordinary stop", async () => {
  const process = {
    id: SDK_SESSION_ID,
    pid: revit.id,
    processStartUtc: new Date(revit.startUtcUnixMs).toISOString(),
  };
  const open = [
    openModel({
      key: DOC_KEY,
      openIncarnationId: DOC_FENCE.incarnationId,
      openSequence: Number(DOC_FENCE.openId),
    }),
  ];
  const frozen = openRevit(process, open, { unresponsive: true });
  const { page, sdk } = await openPage(
    { "session list": sessionCensus([frozen]) },
    "/settings?desk=whole",
  );
  await expect.poll(() => verbsAt(page, SESSION_ID)).toEqual(["force stop"]);
  expect(await hintOf(page, "force stop")).toBe(
    `pe-revit session stop --launch ${SDK_SESSION_ID} --unsaved discard --force`,
  );
  const answers = sessionCensus([openRevit(process, open)]);
  sdk.say({
    replies: {
      ...working,
      "session list": answers,
      "session stop": {
        result: {
          launchId: SDK_SESSION_ID,
          processStop: {
            wasAlive: true,
            exitedCleanly: true,
            killed: false,
            confirmedDead: true,
          },
          shutdownRequestedProducts: ["Pe.Tools"],
          reconciledClaimCount: 0,
          startupDirectoryRetired: true,
          journalPath: "/tmp/j",
          unsavedPolicy: "discard",
          seatReleased: true,
        },
      },
    },
  });
  expect(await clickIn(page, "[data-desk-verbs]", "force stop")).toBe(true);
  await expect.poll(() => clickIn(page, ":popover-open", "force stop, discard edits")).toBe(true);
  await expect.poll(() => deskText(page)).toContain("Revit answers again, so nothing was stopped.");
  await expect.poll(() => verbsAt(page, SESSION_ID)).toEqual(["restart", "stop", "dismiss"]);
  expect(await clickIn(page, "[data-desk-verbs]", "stop")).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...document.querySelectorAll(":popover-open button")].map((b) => b.ariaLabel),
      ),
    )
    .toEqual(["cancel", "stop, discard edits", "save and stop"]);
  expect(sdk.asked().filter((line) => line.startsWith("session.stop"))).toEqual([]);
}, 90_000);

test("Chromium: a force stop refused because the Revit check failed can be pressed again at once", async () => {
  const frozen = sessionCensus([{ ...session, products: [] }]);
  const { page, sdk } = await openPage({ "session list": frozen }, "/settings?desk=whole");
  await expect.poll(() => verbsAt(page, SESSION_ID)).toEqual(["force stop"]);
  const press = async () => {
    expect(await clickIn(page, "[data-desk-verbs]", "force stop")).toBe(true);
    await expect.poll(() => clickIn(page, ":popover-open", "force stop, discard edits")).toBe(true);
  };
  const stops = () => sdk.asked().filter((line) => line.startsWith("session.stop"));
  const listing = (over: Partial<SdkReply>) =>
    sdk.say({
      replies: {
        ...working,
        "session list": { ...frozen, ...over },
        "session stop": {
          result: {
            launchId: SDK_SESSION_ID,
            processStop: {
              wasAlive: true,
              exitedCleanly: true,
              killed: false,
              confirmedDead: true,
            },
            shutdownRequestedProducts: ["Pe.Tools"],
            reconciledClaimCount: 0,
            startupDirectoryRetired: true,
            journalPath: "/tmp/j",
            unsavedPolicy: "discard",
            seatReleased: true,
          },
        },
      },
    });
  listing({ error: { message: "no census" } });
  await press();
  await expect.poll(() => deskText(page)).toContain("no census");
  expect(stops()).toEqual([]);
  await expect.poll(() => blockedVerbs(page)).toEqual([]);
  await expect.poll(() => verbsAt(page, SESSION_ID)).toEqual(["force stop", "dismiss"]);
  listing({});
  await press();
  await expect.poll(stops).toEqual([expect.stringContaining('"force":true')]);
  await expect.poll(() => deskText(page)).toContain("The request ended.");
}, 60_000);

test("Chromium: a stop that cannot save a document names it, and Revit stays on the Desk", async () => {
  const said =
    "Session 'sdk-1' was not stopped. These documents have unsaved changes: 'Pump room'. 'Pump room' has no file to save to. Save them, with 'docs save' or by stopping with --unsaved keep, or stop with --unsaved discard to lose them.";
  const { page, sdk } = await openPage(
    { "session stop": { error: { code: 409, peCode: "INVALID_REQUEST", message: said } } },
    "/settings?desk=whole",
  );
  await expect.poll(() => verbsAt(page, SESSION_ID)).toEqual(["restart", "stop"]);
  expect(await hintOf(page, "stop")).toBe(
    `pe-revit session stop --launch ${SDK_SESSION_ID} --unsaved keep`,
  );
  expect(await clickIn(page, "[data-desk-verbs]", "stop")).toBe(true);
  await expect.poll(() => clickIn(page, ":popover-open", "save and stop")).toBe(true);
  await expect.poll(() => deskText(page)).toContain("'Pump room' has no file to save to.");
  expect(sdk.asked().filter((line) => line.startsWith("session.stop"))).toEqual([
    expect.stringContaining('"unsavedPolicy":"keep"'),
  ]);
  await expect.poll(() => blockedVerbs(page)).toEqual([]);
  await expect.poll(() => verbsAt(page, SESSION_ID)).toEqual(["restart", "stop", "dismiss"]);
}, 60_000);

const RESTARTED = "sdk-restarted";
const resetReply = (
  reopened: readonly string[],
  lost: readonly { title: string; reason: string; path: string | null }[],
): SdkReply => ({
  result: {
    session: {
      ...session,
      launchId: RESTARTED,
      state: "ready",
      startupDirectory: "/tmp/start",
      journalPath: "/tmp/j",
      stateRoot: "/tmp/state",
      products: [],
    },
    readyReceipts: [],
    statuses: [],
    stopped: {
      launchId: SDK_SESSION_ID,
      processStop: { wasAlive: true, exitedCleanly: true, killed: false, confirmedDead: true },
      shutdownRequestedProducts: ["Pe.Tools"],
      reconciledClaimCount: 0,
      startupDirectoryRetired: true,
      journalPath: "/tmp/j",
      unsavedPolicy: "keep",
      seatReleased: true,
    },
    reopenedDocuments: reopened.map((title) => ({ title, path: `/models/${title}.rvt` })),
    documentsNotReopened: lost,
  },
});
const annex = { title: "Annex", reason: "The file is in use.", path: "/models/Annex.rvt" };
const long = ["North", "South", "East"].map((side) => ({
  title: `${side} wing of the teaching hospital`,
  reason: "The file is gone.",
  path: null,
}));

test.each([
  { reopened: ["Tower"], lost: [], says: "Revit restarted and reopened Tower.", why: [] },
  {
    reopened: ["Tower"],
    lost: [annex],
    says: "Not reopened: Annex (The file is in use.)",
    why: ["/models/Annex.rvt", "Reopened: Tower"],
  },
  {
    reopened: [],
    lost: [annex, ...long],
    says: "4 documents were not reopened",
    why: ["Annex: The file is in use.", ...long.map(({ title }) => `${title}: The file is gone.`)],
  },
])(
  "Chromium: after a restart the new Revit's row says '$says' until it is dismissed",
  async ({ reopened, lost, says, why }) => {
    const { page, host, sdk } = await openPage(
      {},
      `/settings?section=revit&session=${SDK_SESSION_ID}`,
    );
    const group = () =>
      page.evaluate(
        () => document.querySelector<HTMLElement>('[aria-label="Revit runtime"]')?.innerText ?? "",
      );
    const press = (label: string) => clickIn(page, '[aria-label="Revit runtime"]', label);
    await expect.poll(() => press("restart")).toBe(true);
    const next = { id: revit.id + 1, startUtcUnixMs: revit.startUtcUnixMs + 60_000 };
    sdk.say({
      replies: {
        ...working,
        "session reset": resetReply(reopened, lost),
      },
    });
    await expect.poll(() => clickIn(page, ":popover-open", "restart, save first")).toBe(true);
    await expect
      .poll(() => sdk.asked().filter((line) => line.startsWith("session.reset")))
      .toEqual([expect.stringMatching(/"unsavedPolicy":"keep".*"reopenDocuments":true/)]);
    sdk.say({
      replies: {
        ...working,
        "session list": sessionCensus([
          openRevit(
            {
              id: RESTARTED,
              pid: next.id,
              processStartUtc: new Date(next.startUtcUnixMs).toISOString(),
            },
            [],
          ),
        ]),
      },
    });
    await host.setSessions([
      {
        ...makeSessionRef(),
        sessionId: "revit-restarted",
        sdkSessionId: RESTARTED,
        process: { ...next, instanceId: "restarted" },
      },
    ]);
    await expect.poll(group).toContain(RESTARTED);
    await expect.poll(group).toContain(says);
    if (!lost.length) expect(await group()).not.toContain("ot reopened");
    const details = await page.evaluate(
      () => document.querySelector('[aria-label="Revit runtime"] details')?.textContent ?? "",
    );
    for (const line of why) expect(details).toContain(line);
    expect(await press("dismiss")).toBe(true);
    await expect.poll(group).not.toContain(says);
    expect(await group()).toContain(RESTARTED);
  },
  60_000,
);

test("Chromium: a restart refused because a document has no file says so, and Revit stays", async () => {
  const said =
    "Session 'sdk-1' was not reset, and nothing was closed. These documents have no file to reopen: 'Pump room'. Save or close them, or reset with --unsaved discard to lose them.";
  const { page } = await openPage(
    { "session reset": { error: { code: 409, peCode: "INVALID_REQUEST", message: said } } },
    "/settings?desk=whole",
  );
  await expect.poll(() => clickIn(page, "[data-desk-verbs]", "restart")).toBe(true);
  expect(await hintOf(page, "restart")).toBe(
    `pe-revit session reset --launch ${SDK_SESSION_ID} --reopen-documents --unsaved keep`,
  );
  await expect.poll(() => clickIn(page, ":popover-open", "restart, save first")).toBe(true);
  await expect.poll(() => deskText(page)).toContain("have no file to reopen: 'Pump room'");
  await expect.poll(() => verbsAt(page, SESSION_ID)).toEqual(["restart", "stop", "dismiss"]);
}, 60_000);

test("Chromium: stop and restart say that a throwaway copy is not kept, even if saved", async () => {
  const { page } = await openPage(
    {
      "doc list": {
        result: { documents: [openModel({ title: "Scratch tower", isDisposableCopy: true })] },
      },
      "op:docs.holdings": {
        result: {
          opName: "docs.holdings",
          productId: "Pe.Tools",
          verdict: "committed",
          effectClass: "readOnly",
          effectKnowledge: "confirmed",
          responseAvailability: "available",
          admittedAtUtc: "2026-12-24T10:00:00.000Z",
          settledAtUtc: "2026-12-24T10:00:00.000Z",
          result: {
            observedAtUtc: "2026-12-24T10:00:00.000Z",
            documentKeyId: "doc-tower",
            isWorkshared: false,
            isModified: false,
            hasUnsavedChanges: false,
            hasSavedNotSyncedChanges: false,
            isDetached: false,
            ownedElementCount: 0,
            borrowedElementIds: [],
            checkedOutWorksetIds: [],
          },
        },
      },
    },
    "/settings?desk=whole",
  );
  await expect.poll(() => deskText(page)).toContain("Scratch tower");
  for (const verb of ["stop", "restart"]) {
    expect(await clickIn(page, "[data-desk-verbs]", verb)).toBe(true);
    await expect
      .poll(() => page.evaluate(() => document.querySelector(":popover-open")?.textContent ?? ""))
      .toMatch(
        /Nothing is unsaved.*Any edits in Scratch tower will not be kept, even if saved: throwaway copies are deleted/,
      );
    expect(await clickIn(page, ":popover-open", "cancel")).toBe(true);
  }
}, 60_000);

test("Chromium: a restart whose new Revit did not start says why, though its row is gone", async () => {
  const said = "Revit 2026 stopped, and the new one did not start: no licence.";
  const { page, host, sdk } = await openPage({}, "/settings?desk=whole");
  await expect.poll(() => clickIn(page, "[data-desk-verbs]", "restart")).toBe(true);
  const reset: SdkReply = { error: { code: 500, message: said }, waitMs: 2000 };
  sdk.say({ replies: { ...working, "session reset": reset } });
  await expect.poll(() => clickIn(page, ":popover-open", "restart, save first")).toBe(true);
  await expect
    .poll(() => sdk.asked().filter((line) => line.startsWith("session.reset")))
    .toHaveLength(1);
  sdk.say({
    replies: { ...working, "session list": sessionCensus([]), "session reset": reset },
  });
  await host.setSessions([]);
  await expect.poll(() => verbsAt(page, SESSION_ID)).toEqual([]);
  const reason = () =>
    page.evaluate(
      () => document.querySelector("[data-desk-whole] [aria-label=Revit]")?.textContent ?? "",
    );
  await expect.poll(reason).toContain(said);
  expect(await clickIn(page, "[aria-label=Revit]", "dismiss")).toBe(true);
  await expect.poll(reason).not.toContain(said);
}, 60_000);

const stoppedReply = (launchId: string): SdkReply => ({
  result: {
    launchId,
    processStop: {
      wasAlive: true,
      exitedCleanly: true,
      killed: false,
      confirmedDead: true,
    },
    shutdownRequestedProducts: ["Pe.Tools"],
    reconciledClaimCount: 0,
    startupDirectoryRetired: true,
    journalPath: "/tmp/j",
    unsavedPolicy: "discard",
    seatReleased: true,
  },
});

const disabledVerbsAt = (page: Page, row: string) =>
  page.evaluate(
    (id) =>
      [
        ...document.querySelectorAll(
          `[data-desk-revit][data-row="${id}"] [data-desk-verbs] > button, [data-desk-revit][data-row="${id}"] [data-desk-verbs] [aria-pressed]`,
        ),
      ]
        .filter((button) => button.ariaDisabled === "true")
        .map((button) => button.ariaLabel),
    row,
  );

test("Chromium: a starting Revit shown during a restart can be force-stopped", async () => {
  const { page, host, sdk } = await openPage({}, "/settings?desk=whole");
  await expect.poll(() => clickIn(page, "[data-desk-verbs]", "restart")).toBe(true);
  const reset: SdkReply = { error: { code: 500, message: "stopped during start" }, waitMs: 5_000 };
  sdk.say({ replies: { ...working, "session reset": reset } });
  await expect.poll(() => clickIn(page, ":popover-open", "restart, save first")).toBe(true);
  await expect
    .poll(() => sdk.asked().filter((line) => line.startsWith("session.reset")))
    .toHaveLength(1);
  const bootingId = "sdk-booting";
  const booting = openRevit(
    {
      id: bootingId,
      pid: revit.id + 1,
      processStartUtc: new Date(revit.startUtcUnixMs + 60_000).toISOString(),
    },
    [],
    { state: "launching", pipeName: null },
  );
  sdk.say({
    replies: {
      ...working,
      "session list": sessionCensus([booting]),
      "session reset": reset,
      "session stop": stoppedReply(bootingId),
    },
  });
  await host.setSessions([]);
  await expect.poll(() => verbsAt(page, bootingId)).toEqual(["force stop"]);
  expect(await disabledVerbsAt(page, bootingId)).toEqual([]);
  expect(await clickIn(page, `[data-desk-revit][data-row="${bootingId}"]`, "force stop")).toBe(
    true,
  );
  await expect
    .poll(() => page.evaluate(() => document.querySelector(":popover-open")?.textContent ?? ""))
    .toContain(
      "Revit is still starting, so nothing can be saved. Force stop ends it and loses anything already opened in it.",
    );
  await expect.poll(() => clickIn(page, ":popover-open", "force stop, discard edits")).toBe(true);
  await expect
    .poll(() => sdk.calls().filter((call) => call.method === "session.stop"))
    .toEqual([
      expect.objectContaining({
        method: "session.stop",
        params: expect.objectContaining({
          launchId: bootingId,
          force: true,
          unsavedPolicy: "discard",
        }),
      }),
    ]);
}, 60_000);

test("Chromium: while a command runs for one Revit, only that Revit's buttons are disabled", async () => {
  const other = { sessionId: "revit-other-session", id: "sdk-other", pid: revit.id + 1 };
  const processStartUtc = new Date(revit.startUtcUnixMs + 60_000).toISOString();
  const { page, host, sdk } = await openPage(
    {
      "session list": sessionCensus([
        session,
        openRevit({ id: other.id, pid: other.pid, processStartUtc }, []),
      ]),
      "session stop": { ...stoppedReply(SDK_SESSION_ID), waitMs: 3_000 },
    },
    "/settings?desk=whole",
  );
  await host.setSessions([
    makeSessionRef(),
    {
      ...makeSessionRef(),
      sessionId: other.sessionId,
      sdkSessionId: other.id,
      process: { id: other.pid, startUtcUnixMs: Date.parse(processStartUtc), instanceId: "other" },
    },
  ]);
  await expect.poll(() => verbsAt(page, SESSION_ID)).toEqual(["restart", "stop"]);
  await expect.poll(() => verbsAt(page, other.sessionId)).toEqual(["restart", "stop"]);
  expect(await clickIn(page, `[data-desk-revit][data-row="${SESSION_ID}"]`, "stop")).toBe(true);
  await expect.poll(() => clickIn(page, ":popover-open", "save and stop")).toBe(true);
  await expect
    .poll(() => sdk.asked().filter((line) => line.startsWith("session.stop")))
    .toHaveLength(1);
  await expect.poll(() => disabledVerbsAt(page, SESSION_ID)).toEqual(["restart", "stop"]);
  expect(await disabledVerbsAt(page, other.sessionId)).toEqual([]);
}, 60_000);

test("Chromium: a starting Revit shown during a start can be force-stopped", async () => {
  const installs: SdkReply = {
    result: [
      {
        majorYear: 2026,
        productVersion: "2026.0",
        installDir: "/revit/2026",
        revitExePath: "/revit/2026/Revit.exe",
        targetFrameworkMoniker: "net8.0-windows",
        hasRuntimeConfig: true,
      },
    ],
  };
  const start: SdkReply = { error: { code: 500, message: "stopped during start" }, waitMs: 5_000 };
  const { page, host, sdk } = await openPage(
    {
      "revit.installs": installs,
      "session list": sessionCensus([]),
      "session start": start,
    },
    "/settings?desk=whole",
  );
  await expect.poll(() => clickIn(page, "[data-desk-whole]", "Start Revit 2026")).toBe(true);
  await expect
    .poll(() => sdk.asked().filter((line) => line.startsWith("session.start")))
    .toHaveLength(1);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.querySelector('[data-desk-whole] button[aria-label="Start Revit 2026"]')
            ?.ariaDisabled ?? null,
      ),
    )
    .toBe("true");
  const startingId = "sdk-starting";
  const starting = openRevit(
    {
      id: startingId,
      pid: revit.id + 2,
      processStartUtc: new Date(revit.startUtcUnixMs + 120_000).toISOString(),
    },
    [],
    { state: "launching", pipeName: null },
  );
  sdk.say({
    replies: {
      ...working,
      "revit.installs": installs,
      "session list": sessionCensus([starting]),
      "session start": start,
      "session stop": stoppedReply(startingId),
    },
  });
  await host.setSessions([]);
  await expect.poll(() => verbsAt(page, startingId)).toEqual(["force stop"]);
  expect(await disabledVerbsAt(page, startingId)).toEqual([]);
  expect(await clickIn(page, `[data-desk-revit][data-row="${startingId}"]`, "force stop")).toBe(
    true,
  );
  await expect.poll(() => clickIn(page, ":popover-open", "force stop, discard edits")).toBe(true);
  await expect
    .poll(() => sdk.calls().filter((call) => call.method === "session.stop"))
    .toEqual([
      expect.objectContaining({
        method: "session.stop",
        params: expect.objectContaining({
          launchId: startingId,
          force: true,
          unsavedPolicy: "discard",
        }),
      }),
    ]);
}, 60_000);
