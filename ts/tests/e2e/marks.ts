import type { Page } from "./cdp.ts";

export const LAYER = ":is([popover]:popover-open, dialog[open])";

export type Marks = {
  busy: boolean;
  urlSettled: boolean;
  picker: boolean;
};

function readMarks(layer: string): Marks {
  const shown = ":not([inert] *)";
  return {
    busy: !!document.querySelector(`[aria-busy="true"]${shown}`),
    urlSettled: !!document.querySelector(`[data-url-settled]${shown}`),
    picker: !!document.querySelector(`${layer} [role="option"]`),
  };
}

export const marks = (page: Pick<Page, "evaluate">) => page.evaluate(readMarks, LAYER);
export const settled = (m: Marks) => m.urlSettled && !m.busy && !m.picker;
