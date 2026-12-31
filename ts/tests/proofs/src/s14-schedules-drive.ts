import type { GestureTarget } from "@pe/browser";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "vite-plus/test";

export interface S14PageDriver {
  readonly page: {
    evaluate<T>(fn: () => T): Promise<T>;
    evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T>;
  };
  readonly click: (target: GestureTarget) => Promise<unknown>;
  readonly type: (
    target: GestureTarget,
    value: string,
    options?: { submit?: boolean },
  ) => Promise<unknown>;
  readonly press: (key: string) => Promise<unknown>;
  readonly shot: (name: string) => Promise<unknown>;
}

export interface S14ExpectedCell {
  uniqueId: string;
  paramIdx: number;
  guid: string;
  text: string;
  unit: string;
  spec: string;
}

export function buildS14PasteTsv(
  rows: ReadonlyArray<{ readonly uniqueId: string }>,
  paramsList: ReadonlyArray<{ readonly guid: string }>,
  colUnits: ReadonlyArray<{ readonly typeId: string; readonly specTypeId: string }>,
) {
  const expectedPasted = new Map<string, S14ExpectedCell>();
  const tsvLines: string[] = [];
  const valFor = (r: number, cIdx: number) => {
    if (cIdx === 0) return String(510 + r * 10);
    if (cIdx === 1) return String(610 + r * 10);
    if (cIdx === 2) return String(11 + r);
    if (cIdx === 3) return String(21 + r);
    if (cIdx === 4) return (1.1 + r * 0.2).toFixed(1);
    return (3.1 + r * 0.2).toFixed(1);
  };

  for (let r = 0; r < 7; r++) {
    const cols = r === 0 ? 7 : r < 6 ? 6 : 3;
    const line: string[] = [];
    for (let dc = 0; dc < cols; dc++) {
      if (r === 0 && dc === 1) {
        line.push("");
        continue;
      }
      if (r === 0 && dc === 2) {
        line.push("not-a-length");
        continue;
      }
      if (r === 0 && dc === 6) {
        line.push("99");
        continue;
      }
      const text = valFor(r, dc);
      line.push(text);
      const u = colUnits[dc]!;
      const p = paramsList[dc]!;
      expectedPasted.set(`${r}:${dc}`, {
        uniqueId: rows[r]!.uniqueId,
        paramIdx: dc,
        guid: p.guid,
        text,
        unit: u.typeId,
        spec: u.specTypeId,
      });
    }
    tsvLines.push(line.join("\t"));
  }
  expect(tsvLines.reduce((acc, l) => acc + l.split("\t").length, 0)).toBe(40);
  expect(expectedPasted.size).toBe(37);
  return { tsv: tsvLines.join("\n"), expectedPasted };
}

export interface S14DriveOptions {
  readonly tsv: string;
  readonly expectedPasted: Map<string, S14ExpectedCell>;
  readonly countStagedEdits: () => Promise<number>;
  readonly readWireEntries: () => ReadonlyArray<{ readonly itemCount: number }>;
  readonly assertWireBatch?: boolean;
  readonly stagePeaProposalOnRow2: () => Promise<number>;
  readonly triggerExternalChange: () => Promise<void>;
  readonly evidenceDir?: string;
  readonly signal?: AbortSignal;
}

const POLL = { timeout: 60_000, interval: 150 } as const;

export async function driveS14Schedules(view: S14PageDriver, opts: S14DriveOptions) {
  const observations: Record<string, unknown> = {};
  try {
    await expect
      .poll(
        () =>
          view.page.evaluate(() => {
            const c01 = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]');
            const c02 = document.querySelector<HTMLElement>('[data-grid-cell="0:2"]');
            const hint = c02?.dataset.hint ?? "";
            const hasRev = /\br\d+\b/.test(document.body.innerText);
            return (
              c01?.querySelector(".pe-grid-cell-value")?.textContent === "orig-c-1" &&
              Boolean(c02) &&
              c02?.getAttribute("aria-readonly") !== "true" &&
              !hint.includes("Reading Parameter Values Work") &&
              hasRev
            );
          }),
        POLL,
      )
      .toBe(true);

    const beforePaste02 = await view.page.evaluate(
      () => document.querySelector('[data-grid-cell="0:2"] .pe-grid-cell-value')?.textContent ?? "",
    );
    const beforePaste03 = await view.page.evaluate(
      () => document.querySelector('[data-grid-cell="0:3"] .pe-grid-cell-value')?.textContent ?? "",
    );

    const wireBeforePaste = opts.readWireEntries().length;
    await view.click('[data-grid-cell="0:2"]');
    await expect
      .poll(
        () =>
          view.page.evaluate(() => document.activeElement?.getAttribute("data-grid-cell") ?? null),
        POLL,
      )
      .toBe("0:2");
    const t0 = performance.now();
    await view.page.evaluate((text) => {
      const grid = document.querySelector('[role="grid"]')!;
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      grid.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
      );
      return true;
    }, opts.tsv);

    await expect.poll(opts.countStagedEdits, POLL).toBe(37);
    const pasteElapsedMs = Math.round(performance.now() - t0);

    const wireAfterPaste = opts.readWireEntries().slice(wireBeforePaste);
    const pasteUi = await view.page.evaluate(() => ({
      notice: document.querySelector("[data-grid-notice]")?.textContent ?? "",
      refused04: Boolean(
        document.querySelector('[data-grid-cell="0:4"]')?.hasAttribute("data-grid-refused"),
      ),
      alertText: document.querySelector(".pe-grid-refusal-note")?.textContent ?? "",
      blank03Val:
        document.querySelector('[data-grid-cell="0:3"] .pe-grid-cell-value')?.textContent ?? "",
      blank03Staged:
        document.querySelector('[data-grid-cell="0:3"]')?.getAttribute("data-staged") ?? null,
    }));
    observations.paste40 = {
      elapsedMs: pasteElapsedMs,
      wireCalls: wireAfterPaste,
      stagedCount: 37,
      pasteUi,
    };
    if (opts.evidenceDir) {
      writeFileSync(
        join(opts.evidenceDir, "s14-paste-metrics.json"),
        JSON.stringify(observations.paste40, null, 2),
      );
    }
    if (opts.assertWireBatch) {
      expect(wireAfterPaste, JSON.stringify(wireAfterPaste)).toHaveLength(1);
      expect(wireAfterPaste[0]!.itemCount).toBe(38);
    }
    expect(pasteUi.notice).toContain("Skipped 1 locked cell");
    expect(pasteUi.refused04).toBe(true);
    expect(pasteUi.alertText.trim().length).toBeGreaterThan(0);
    expect(pasteUi.blank03Val).toBe(beforePaste03);
    expect(pasteUi.blank03Staged).toBeNull();
    await view.shot("s14-live-01-40cell-paste.png");

    await view.press("Escape");
    await view.press("Escape");

    await view.page.evaluate(() => {
      const s = document.querySelector<HTMLElement>(".pe-grid-scroller");
      if (s) s.scrollLeft = 0;
      return true;
    });
    await view.click('[data-grid-cell="0:2"]');
    const fillSourceVal = await view.page.evaluate(
      () => document.querySelector('[data-grid-cell="0:2"] .pe-grid-cell-value')?.textContent ?? "",
    );
    await view.press("Shift+ArrowDown");
    await view.press("Shift+ArrowDown");
    await view.press("Control+d");
    await expect
      .poll(
        () =>
          view.page.evaluate(() => [
            document.querySelector('[data-grid-cell="1:2"] .pe-grid-cell-value')?.textContent ?? "",
            document.querySelector('[data-grid-cell="2:2"] .pe-grid-cell-value')?.textContent ?? "",
          ]),
        POLL,
      )
      .toEqual([fillSourceVal, fillSourceVal]);
    await view.shot("s14-live-02-fill-down.png");
    opts.expectedPasted.get("1:0")!.text = opts.expectedPasted.get("0:0")!.text;
    opts.expectedPasted.get("2:0")!.text = opts.expectedPasted.get("0:0")!.text;
    observations.fillDown = { source: fillSourceVal, rowsFilled: [1, 2] };

    await view.page.evaluate(() => {
      const s = document.querySelector<HTMLElement>(".pe-grid-scroller");
      if (s) s.scrollLeft = 0;
      return true;
    });
    await view.click('[data-grid-cell="0:1"]');
    await view.press("Enter");
    await view.type(".pe-grid-cell input", "HUMAN-LIVE-W23", { submit: false });

    const revBeforeW23 = await opts.stagePeaProposalOnRow2();

    await view.press("Enter");
    await expect
      .poll(
        () =>
          view.page.evaluate(() => ({
            c01Val:
              document.querySelector('[data-grid-cell="0:1"] .pe-grid-cell-value')?.textContent ??
              "",
            c01Staged:
              document.querySelector('[data-grid-cell="0:1"]')?.getAttribute("data-staged") ?? null,
            c11Val:
              document.querySelector('[data-grid-cell="1:1"] .pe-grid-cell-value')?.textContent ??
              "",
            c11Proposal: Boolean(
              document.querySelector('[data-grid-cell="1:1"]')?.hasAttribute("data-proposal"),
            ),
            refused: [...document.querySelectorAll<HTMLElement>("[data-grid-refused]")].map(
              (el) => el.dataset.gridCell ?? "",
            ),
          })),
        POLL,
      )
      .toEqual({
        c01Val: "HUMAN-LIVE-W23",
        c01Staged: "human",
        c11Val: "PEA-PROP-ROW2",
        c11Proposal: true,
        refused: ["0:4"],
      });
    await view.shot("s14-live-03-w23-proposal-and-human.png");
    observations.w23 = { revBeforeW23, humanSavedFirstEnter: true, peaProposalKept: true };

    await view.click('button[aria-label^="Reject "]');
    await expect
      .poll(
        () => view.page.evaluate(() => document.querySelectorAll("[data-proposal]").length),
        POLL,
      )
      .toBe(0);

    await view.page.evaluate(() => {
      const w = window as unknown as {
        __s14Frames?: Array<{ cell: string; text: string; pending: boolean }>;
      };
      w.__s14Frames = [];
      const record = (cell: string) => {
        const el = document.querySelector(`[data-grid-cell="${cell}"]`);
        const text = el?.querySelector(".pe-grid-cell-value")?.textContent ?? "";
        w.__s14Frames!.push({
          cell,
          text,
          pending: Boolean(el?.hasAttribute("data-grid-pending")),
        });
      };
      const obs = new MutationObserver(() => {
        record("0:1");
        record("0:2");
      });
      const grid = document.querySelector('[role="grid"]')!;
      obs.observe(grid, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });
      return true;
    });

    await view.click({ role: "button", name: "Write to Revit" });
    await expect
      .poll(
        () => view.page.evaluate(() => Boolean(document.querySelector('[aria-label="apply"]'))),
        POLL,
      )
      .toBe(true);
    await view.click({ role: "button", name: "apply" });

    await expect
      .poll(
        () =>
          view.page.evaluate(() => ({
            staged: document.querySelectorAll('[data-staged="human"]').length,
            pending: document.querySelectorAll("[data-grid-pending]").length,
            c01:
              document.querySelector('[data-grid-cell="0:1"] .pe-grid-cell-value')?.textContent ??
              "",
            c02:
              document.querySelector('[data-grid-cell="0:2"] .pe-grid-cell-value')?.textContent ??
              "",
          })),
        POLL,
      )
      .toEqual({
        staged: 0,
        pending: 0,
        c01: "HUMAN-LIVE-W23",
        c02: fillSourceVal,
      });

    await delay(1500, undefined, opts.signal ? { signal: opts.signal } : undefined);
    const postApplyState = await view.page.evaluate(
      ({ orig01, orig02 }) => {
        const w = window as unknown as {
          __s14Frames?: Array<{ cell: string; text: string; pending: boolean }>;
        };
        const frames = w.__s14Frames ?? [];
        return {
          staleAfterQuiet: Boolean(
            document.querySelector('button[aria-label="Refresh"][data-stale]'),
          ),
          flashedOrig01: frames.some((f) => f.cell === "0:1" && f.text === orig01),
          flashedOrig02: frames.some((f) => f.cell === "0:2" && f.text === orig02),
          sawPending: frames.some((f) => f.pending),
          frameCount: frames.length,
        };
      },
      { orig01: "orig-c-1", orig02: beforePaste02 },
    );
    expect(postApplyState.staleAfterQuiet).toBe(false);
    expect(postApplyState.flashedOrig01).toBe(false);
    expect(postApplyState.flashedOrig02).toBe(false);
    await view.shot("s14-live-04-after-apply-current.png");
    observations.postApply = postApplyState;

    await opts.triggerExternalChange();
    await expect
      .poll(
        () =>
          view.page.evaluate(() =>
            Boolean(document.querySelector('button[aria-label="Refresh"][data-stale]')),
          ),
        POLL,
      )
      .toBe(true);
    await view.shot("s14-live-05-external-stale.png");
    observations.externalStale = true;
    return observations;
  } catch (err) {
    await view.shot("s14-live-failure.png").catch(() => {});
    if (opts.evidenceDir) {
      const diag = await view.page
        .evaluate(() => ({
          notice: document.querySelector("[data-grid-notice]")?.textContent ?? null,
          alert: document.querySelector(".pe-grid-refusal-note")?.textContent ?? null,
          c02ReadOnly:
            document
              .querySelector<HTMLElement>('[data-grid-cell="0:2"]')
              ?.getAttribute("aria-readonly") ?? null,
          c02Hint:
            document.querySelector<HTMLElement>('[data-grid-cell="0:2"]')?.dataset.hint ?? null,
          activeCell: document.activeElement?.getAttribute("data-grid-cell") ?? null,
          stagedCount: document.querySelectorAll('[data-staged="human"]').length,
          body: document.body.innerText.slice(0, 1500),
        }))
        .catch(() => null);
      writeFileSync(join(opts.evidenceDir, "failure-dom.json"), JSON.stringify(diag, null, 2));
    }
    throw err;
  }
}

export async function driveColumnUnits(view: S14PageDriver) {
  await expect
    .poll(
      () =>
        view.page.evaluate(
          () => document.querySelector('[data-grid-cell="0:1"] .pe-grid-cell-value')?.textContent,
        ),
      POLL,
    )
    .toBe("orig-c-1");
  const waitStaged = async (row: number) => {
    await expect
      .poll(
        () =>
          view.page.evaluate(
            (r) => document.querySelector(`[data-grid-cell="${r}:2"]`)?.getAttribute("data-staged"),
            row,
          ),
        POLL,
      )
      .toBe("human");
  };
  await view.click('[data-grid-cell="2:2"]');
  const copied = await view.page.evaluate(() => {
    const clipboardData = new DataTransfer();
    document
      .querySelector('[role="grid"]')!
      .dispatchEvent(
        new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }),
      );
    return clipboardData.getData("text/plain");
  });
  await view.press("Shift+ArrowDown");
  await view.press("Control+d");
  await waitStaged(3);
  await view.click('[data-grid-cell="4:2"]');
  await view.page.evaluate((text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    document
      .querySelector('[role="grid"]')!
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    return true;
  }, copied);
  await waitStaged(4);
  await view.click('[data-grid-cell="5:2"]');
  await view.press("Shift+ArrowDown");
  await view.press("Control+d");
  await waitStaged(6);
  const staged = [];
  for (const [coord, text] of [
    ["0:2", "300"],
    ["1:2", "300 L/s"],
    ["0:4", "24"],
  ] as const) {
    const selector = `[data-grid-cell="${coord}"]`;
    await view.click(selector);
    await view.press("Enter");
    await view.type(".pe-grid-cell input", text, { submit: true });
    await expect
      .poll(
        () =>
          view.page.evaluate(
            (s) => document.querySelector(s)?.getAttribute("data-staged"),
            selector,
          ),
        POLL,
      )
      .toBe("human");
    staged.push(await view.page.evaluate((s) => document.querySelector(s)?.textContent, selector));
  }
  await view.click({ role: "button", name: "Write to Revit" });
  await expect
    .poll(() => view.page.evaluate(() => !!document.querySelector('[aria-label="apply"]')), POLL)
    .toBe(true);
  const preview = await view.page.evaluate(() => document.body.innerText);
  await view.click({ role: "button", name: "apply" });
  await expect
    .poll(
      () =>
        view.page.evaluate(
          () => document.querySelectorAll("[data-staged], [data-grid-pending]").length,
        ),
      POLL,
    )
    .toBe(0);
  return { staged, preview, copied };
}
