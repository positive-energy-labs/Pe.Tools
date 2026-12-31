import type { GestureTarget } from "@pe/browser";
import { expect } from "vite-plus/test";

export interface ScheduleBrowserDriver {
  readonly page: {
    evaluate<T>(fn: () => T): Promise<T>;
    evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T>;
  };
  readonly text: () => Promise<string>;
  readonly click: (target: GestureTarget) => Promise<void>;
  readonly type: (
    target: GestureTarget,
    value: string,
    options?: { submit?: boolean },
  ) => Promise<void>;
  readonly press: (key: string) => Promise<void>;
  readonly shot: (name: string) => Promise<unknown>;
}

export interface ScheduleS13DriveOptions {
  readonly typeColIdx: number;
  readonly instColIdx: number;
  readonly unitColIdx?: number;
  readonly calcColIdx?: number;
  readonly combColIdx?: number;
  readonly row1Idx?: number;
  readonly row2Idx?: number;
  readonly row2Mark: string;
  readonly originalTypeValue: string;
  readonly originalInst1: string;
  readonly originalInst2: string;
  readonly typeValueA: string;
  readonly typeValueB: string;
  readonly humanInstValue: string;
  readonly peaInstValue: string;
  readonly totalPlaced: number;
  readonly hiddenCount: number;
  readonly stagePeaProposal: () => Promise<void>;
  readonly triggerExternalChange?: () => Promise<void>;
}

export async function driveScheduleS13(view: ScheduleBrowserDriver, opts: ScheduleS13DriveOptions) {
  const POLL = { timeout: 25_000, interval: 150 };
  const r1 = opts.row1Idx ?? 0;
  const r2 = opts.row2Idx ?? 1;
  const typeCell1 = `[data-grid-cell="${r1}:${opts.typeColIdx}"]`;
  const typeCell2 = `[data-grid-cell="${r2}:${opts.typeColIdx}"]`;
  const instCell1 = `[data-grid-cell="${r1}:${opts.instColIdx}"]`;
  const instCell2 = `[data-grid-cell="${r2}:${opts.instColIdx}"]`;

  const readCell = (sel: string) =>
    view.page.evaluate((s) => {
      const el = document.querySelector<HTMLElement>(s);
      if (!el) return null;
      return {
        text: el.innerText.replace(/\s+/g, " ").trim(),
        value: el.querySelector(".pe-grid-cell-value")?.textContent ?? null,
        prior: el.querySelector(".pe-grid-cell-prior")?.textContent ?? null,
        staged: el.dataset.staged ?? null,
        proposal: "proposal" in el.dataset,
        tone: el.dataset.tone ?? null,
        wash: "wash" in el.dataset,
        hint: el.dataset.hint ?? null,
      };
    }, sel);

  const reachText = () =>
    view.page.evaluate(
      () =>
        document
          .querySelector<HTMLElement>("[data-type-reach]")
          ?.innerText.replace(/\s+/g, " ")
          .trim() ?? "",
    );

  const editCell = async (sel: string, value: string) => {
    await view.click(sel);
    await view.press("Enter");
    await view.type(".pe-grid-cell input", value, { submit: true });
  };

  await expect
    .poll(() => readCell(typeCell1), POLL)
    .toMatchObject({ value: opts.originalTypeValue, staged: null });

  const headers = await view.page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".pe-grid-headcell")].map((h) =>
      h.innerText.replace(/\s+/g, " ").trim(),
    ),
  );
  const buttons = await view.page.evaluate(() =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].map((b) =>
      (b.innerText || b.getAttribute("aria-label") || "").trim(),
    ),
  );
  expect(headers[opts.typeColIdx]).toContain("(Type)");
  if (opts.calcColIdx !== undefined) expect(headers[opts.calcColIdx]).toContain("· ƒ");
  if (opts.combColIdx !== undefined) expect(headers[opts.combColIdx]).toContain("· comb");
  if (opts.unitColIdx !== undefined) expect(headers[opts.unitColIdx]!.length).toBeGreaterThan(0);
  expect(buttons.some((b) => /Firm setting/i.test(b))).toBe(false);
  expect(buttons.some((b) => /Refresh/i.test(b))).toBe(true);

  await view.click(typeCell1);
  await expect.poll(reachText, POLL).toContain(`${opts.totalPlaced} placed`);
  if (opts.hiddenCount > 0) expect(await reachText()).toContain(`${opts.hiddenCount} filtered out`);

  await editCell(typeCell1, opts.typeValueA);
  await expect
    .poll(() => readCell(typeCell1), POLL)
    .toMatchObject({
      value: opts.typeValueA,
      prior: `${opts.originalTypeValue} →`,
      staged: "human",
    });
  await expect
    .poll(() => readCell(typeCell2), POLL)
    .toMatchObject({
      value: opts.typeValueA,
      prior: `${opts.originalTypeValue} →`,
      staged: "human",
    });

  await editCell(typeCell2, opts.typeValueB);
  await expect
    .poll(() => readCell(typeCell1), POLL)
    .toMatchObject({
      value: opts.typeValueB,
      prior: `${opts.originalTypeValue} →`,
      staged: "human",
    });
  await expect
    .poll(() => readCell(typeCell2), POLL)
    .toMatchObject({
      value: opts.typeValueB,
      prior: `${opts.originalTypeValue} →`,
      staged: "human",
    });
  const reachAfterTypeEdit = await reachText();
  expect(reachAfterTypeEdit).toContain(`${opts.totalPlaced} placed`);
  if (opts.hiddenCount > 0)
    expect(reachAfterTypeEdit).toContain(`${opts.hiddenCount} filtered out`);
  await view.shot("after-type-edit-both-rows.png");

  await editCell(instCell1, opts.humanInstValue);
  await expect
    .poll(() => readCell(instCell1), POLL)
    .toMatchObject({
      value: opts.humanInstValue,
      prior: `${opts.originalInst1} →`,
      staged: "human",
    });
  expect(await readCell(instCell2)).toMatchObject({ value: opts.originalInst2, staged: null });

  await opts.stagePeaProposal();
  await expect
    .poll(() => readCell(instCell2), POLL)
    .toMatchObject({
      value: opts.peaInstValue,
      prior: `${opts.originalInst2} →`,
      proposal: true,
      tone: "pea",
      wash: true,
      staged: null,
    });
  const reviewText = await view.page.evaluate(
    () =>
      document
        .querySelector('[aria-label="Pea\'s values to review"]')
        ?.textContent?.replace(/\s+/g, " ")
        .trim() ?? "",
  );
  expect(reviewText).toContain(opts.row2Mark);
  expect(reviewText).not.toMatch(/\belement\s+[a-z0-9-]+/i);
  await view.shot("after-pea-proposal-and-person-edit.png");

  await view.click({ role: "button", name: new RegExp(`^Accept .*${opts.row2Mark}`) });
  await expect
    .poll(() => readCell(instCell2), POLL)
    .toMatchObject({
      value: opts.peaInstValue,
      prior: `${opts.originalInst2} →`,
      staged: "pea",
      tone: "pea",
      wash: true,
    });

  await view.click({ role: "button", name: "Write to Revit" });
  await expect.poll(view.text, POLL).toContain(`${opts.totalPlaced} placed`);
  expect(await view.text()).toContain(opts.typeValueB);
  expect(await view.text()).toContain(opts.humanInstValue);
  expect(await view.text()).toContain(opts.peaInstValue);
  await view.shot("after-write-preview.png");

  await view.click({ role: "button", name: "apply" });
  await expect
    .poll(() => readCell(typeCell1), POLL)
    .toMatchObject({ value: opts.typeValueB, staged: null });
  await expect
    .poll(() => readCell(typeCell2), POLL)
    .toMatchObject({ value: opts.typeValueB, staged: null });
  await expect
    .poll(() => readCell(instCell1), POLL)
    .toMatchObject({ value: opts.humanInstValue, staged: null });
  await expect
    .poll(() => readCell(instCell2), POLL)
    .toMatchObject({ value: opts.peaInstValue, staged: null });
  await view.shot("after-apply.png");

  let sawStaleMark = false;
  if (opts.triggerExternalChange) {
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
    sawStaleMark = true;
    await view.shot("after-stale-mark.png");
  }
  await view.click({ role: "button", name: "Refresh" });
  await expect
    .poll(
      () =>
        view.page.evaluate(() =>
          Boolean(document.querySelector('button[aria-label="Refresh"][data-stale]')),
        ),
      POLL,
    )
    .toBe(false);
  await expect
    .poll(() => readCell(typeCell1), POLL)
    .toMatchObject({ value: opts.typeValueB, staged: null });

  return { headers, reachAfterTypeEdit, reviewText, sawStaleMark };
}
