/**
 * SCT-75 R5, the browser half: `runOp` (apps/web/src/frame/run-op.ts) in real headless Chromium,
 * driven as a person drives it. The real in-process host serves the built web app; Revit is the
 * sct75 bridge-frame peer. Find (Ctrl+Shift+K) opens a Place on the document, then picks the recent
 * view "Level 1": its verb is `runOp("revit.context.navigate")`, which goes to `/actions` through
 * the real `submitAction`. Each case reads what the person sees (`data-outcome`: "refused" or
 * "error"), the browser's own pending slot in `localStorage`, and the dispatches the peer recorded.
 * Build the app first: `PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build`.
 */
import { gestures, openBrowser } from "@pe/browser";
import { BridgeWireCodes } from "@pe/host-contracts/pe-revit-contract";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { boot, evidence, frame, type Reply, type Wire } from "./sct75-harness.ts";

const NAVIGATE = "revit.context.navigate";
const COMMAND = "revit.apply.command.execute";
const commands = (w: Wire) => ({
  status: 200,
  frame: {
    requestId: w.requestId,
    key: w.key,
    verdict: "ok",
    result: {
      rows: [
        {
          id: "ID_OBJECTS_WALL",
          title: "Wall",
          path: "Architecture > Build > Wall",
          shortcut: "WA",
          canPost: true,
          iconPngBase64: null,
        },
      ],
      page: { totalCount: 1, returnedCount: 1, isTruncated: false },
    },
  },
});

test("SCT-75 R5 runOp in a real browser says refused only when nothing ran", async () => {
  const h = await boot({ webRoot: webClient });
  let execute: Reply = frame("ok", { result: {} });
  h.answer((w) =>
    w.key === "revit.read.commands.list"
      ? commands(w)
      : w.key === "revit.context.recent-views"
        ? frame("ok", {
            result: { views: [{ viewId: 311, title: "Level 1", viewType: "FloorPlan" }] },
          })(w)
        : w.key === NAVIGATE
          ? execute(w)
          : frame("ok", { result: {} })(w),
  );
  const browser = await openBrowser({ mode: "headless" });
  try {
    const page = await browser.page();
    const g = gestures(page);
    const settle = (ms: number) => new Promise((done) => setTimeout(done, ms));
    await page.send("Page.navigate", { url: `${h.base}/` });
    const shown = (selector: string) =>
      page.evaluate((s: string) => !!document.querySelector(s), selector);
    await expect
      .poll(() => page.evaluate(() => document.body.innerText.length > 0), { timeout: 15_000 })
      .toBe(true);
    const find = async (text: string) => {
      // Until the app is listening, the chord does nothing; a person presses it again.
      const open = () =>
        page.evaluate(() => !!document.activeElement?.matches("[role=dialog] input[type=search]"));
      await expect
        .poll(
          async () => (await open()) || (await g.press("Ctrl+Shift+k"), await settle(250), open()),
          { timeout: 15_000 },
        )
        .toBe(true);
      for (const key of text) await g.press(key);
    };
    // Open a tool Place on the one open document, so Find's Revit rows have a target.
    await find("Rooms");
    await expect.poll(() => g.locate({ name: "Rooms" }), { timeout: 10_000 }).not.toBeNull();
    await g.press("Enter");
    await expect
      .poll(() => page.evaluate(() => location.pathname), { timeout: 10_000 })
      .not.toBe("/");
    await find("Model.rvt");
    await expect.poll(() => g.locate({ name: "Model.rvt" }), { timeout: 10_000 }).not.toBeNull();
    await g.press("Enter");
    await settle(1_500);

    const slots = () =>
      page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("pe-action:")));
    /** Pick a row in Find: what the person is told, the browser's pending slots, the dispatches. */
    const pick = async (c: string, row: string, op: string, before?: () => void) => {
      const fromSlots = await slots();
      const fromSent = h.sent.filter((s) => s.key === op).length;
      // A recent view shows while the query is empty; a command is found by typing its name.
      await find(row === "Level 1" ? "" : row);
      const target = { name: new RegExp(`^${row}`), within: "[role=dialog]" };
      await expect.poll(() => g.locate(target), { timeout: 15_000 }).not.toBeNull();
      before?.();
      // While the dialog is still settling, a press can land on the page under it; press again.
      await expect
        .poll(async () => (await g.click(target)).outcome, { timeout: 10_000 })
        .toBe("done");
      await expect
        .poll(() => shown("[role=dialog] output[data-outcome]"), { timeout: 15_000 })
        .toBe(true);
      const told = await page.evaluate(() => {
        const out = document.querySelector("[role=dialog] output[data-outcome]")!;
        return { kind: out.getAttribute("data-outcome"), text: out.textContent };
      });
      const out = {
        told,
        pendingSlotsAdded: (await slots()).filter((k) => !fromSlots.includes(k)).length,
        dispatched: h.sent.filter((s) => s.key === op).length - fromSent,
      };
      evidence({ case: `r5-browser/${c}`, ...out });
      await g.press("Escape");
      await settle(300);
      return out;
    };

    // The Commands row's verb is an Internal leaf: the host refuses it in `bind`, before anything is
    // sent, and says so (SCT-78). The person is told refused, and the slot is let go.
    const command = await pick("command-row-internal-leaf", "Wall", COMMAND);
    expect(command).toMatchObject({ told: { kind: "refused" }, pendingSlotsAdded: 0 });
    expect(command.dispatched).toBe(0);

    // Revit refused it before running: the person is told refused, and the slot is let go.
    execute = frame("refused", { code: "op.refused-before-dispatch" });
    const refused = await pick("revit-refused-before-dispatch", "Level 1", NAVIGATE);
    expect(refused).toMatchObject({ told: { kind: "refused" }, pendingSlotsAdded: 0 });
    expect(refused.dispatched).toBe(1);

    // Revit may have run it: never "refused".
    execute = frame("refused", { code: BridgeWireCodes.AttemptOutcomeUnknown });
    const unknown = await pick("revit-outcome-unknown", "Level 1", NAVIGATE);
    expect(unknown.told.kind).toBe("error");
    expect(unknown.dispatched).toBe(1);

    // The host itself cannot say (journal storage fails on admission): never "refused", and the
    // browser keeps the action pending.
    execute = frame("ok", { result: {} });
    const db = new DatabaseSync(h.dbPath);
    const storage = await pick("host-journal-storage", "Level 1", NAVIGATE, () =>
      db.exec("ALTER TABLE command RENAME TO command_away"),
    );
    db.exec("ALTER TABLE command_away RENAME TO command");
    db.close();
    expect(storage.told.kind).toBe("error");
    expect(storage.pendingSlotsAdded).toBe(1);
    expect(storage.dispatched).toBe(0);
  } finally {
    await browser.close();
    await h.close();
  }
}, 120_000);
