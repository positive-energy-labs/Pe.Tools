import type { BrowserPage } from "@pe/browser";
import { expect } from "vite-plus/test";

const look = (page: BrowserPage, label: string) =>
  page.evaluate((name) => {
    const scroller = document.querySelector<HTMLElement>(
      '[role="grid"][aria-label="Sheet cells"] [data-scroll]',
    );
    const drawn = [...(scroller?.querySelectorAll<HTMLElement>("[data-sheet-cell]") ?? [])];
    if (!scroller || !drawn.length) return null;
    const pane = scroller.getBoundingClientRect();
    const middle = { x: pane.x + pane.width / 2, y: pane.y + scroller.clientHeight / 2 };
    const row = drawn.find((at) => at.dataset.sheetCell === name);
    const box = row?.getBoundingClientRect();
    const y = box && box.y + box.height / 2;
    return {
      middle,
      step: scroller.clientHeight / 2,
      top: scroller.scrollTop,
      atTop: scroller.scrollTop < 1,
      atEnd: scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 1,
      above: y !== undefined && y < middle.y,
      seen: y !== undefined && !!row?.contains(document.elementFromPoint(middle.x, y)),
      drawn: drawn.map((at) => at.dataset.sheetCell!),
    };
  }, label);

export const wheelToSetting = async (page: BrowserPage, label: string) => {
  await page.send("Page.bringToFront");
  await expect
    .poll(() => look(page, label), { message: "The Settings grid has rows" })
    .toBeTruthy();
  let passedEnd = false;
  for (;;) {
    const now = (await look(page, label))!;
    if (now.seen) return;
    passedEnd ||= now.atEnd;
    const up = passedEnd || now.above;
    if (up && now.atTop)
      throw new Error(
        `Wheeled the Settings grid to its end and back to its top without reaching "${label}"; rows drawn at the top: ${now.drawn.join(", ")}`,
      );
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      ...now.middle,
      deltaX: 0,
      deltaY: up ? -now.step : now.step,
    });
    let last = now.top;
    await expect
      .poll(
        async () => {
          const before = last;
          last = (await look(page, label))!.top;
          return last !== now.top && last === before;
        },
        { message: `The wheel moves the Settings grid on the way to "${label}"` },
      )
      .toBe(true);
  }
};
