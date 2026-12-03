// @vitest-environment jsdom
import { afterEach, expect, test } from "vite-plus/test";
import { obscuredByApp } from "./obscured";

afterEach(() => document.body.replaceChildren());

const mark = (html: string) => {
  document.body.innerHTML = html;
  return document.querySelector<HTMLElement>("[data-run-end]")!;
};

test.each([
  [
    "a marker that hides itself from assistive tech",
    '<main><div data-run-end aria-hidden="true"></div></main>',
    false,
  ],
  [
    "a dialog's scrim elsewhere",
    '<main><div data-run-end></div></main><div data-slot="dialog-overlay"></div>',
    true,
  ],
  ["a modal elsewhere", '<main><div data-run-end></div></main><div aria-modal="true"></div>', true],
  ["the marker inside the modal", '<div aria-modal="true"><div data-run-end></div></div>', false],
  ["a folded pane", "<section inert><div data-run-end></div></section>", true],
  ["a hidden pane", "<section hidden><div data-run-end></div></section>", true],
  ["content a modal hid", '<section aria-hidden="true"><div data-run-end></div></section>', true],
])("%s", (_name, html, covered) => {
  expect(obscuredByApp(mark(html))).toBe(covered);
});
