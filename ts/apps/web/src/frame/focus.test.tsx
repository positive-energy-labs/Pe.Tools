// @vitest-environment jsdom
import { afterEach, beforeAll, expect, test } from "vite-plus/test";
import { act, cleanup, render } from "@testing-library/react";
import { useKeepFocus } from "./focus";

afterEach(cleanup);
// jsdom draws nothing; an element is shown unless it or an ancestor is `hidden`.
beforeAll(() => {
  HTMLElement.prototype.checkVisibility = function (this: HTMLElement) {
    return !this.closest("[hidden]");
  };
});
const frame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));

// DRIVER-J4-FOCUS: crossing 700 -> 699 moved the band's Tutorial into the drawer and focus fell to BODY.
function Band({ compact }: { compact: boolean }) {
  useKeepFocus(String(compact));
  return (
    <nav aria-label="Global navigation">
      <div role="group" aria-label="Situation and Tutorial shortcuts">
        {/* Keyed: the real band remounts its controls in the drawer, it never relabels one. */}
        {compact ? (
          <button key="drawer" aria-label="Show Situation" />
        ) : (
          <button key="tutorial" aria-label="How this tool works" />
        )}
      </div>
    </nav>
  );
}

test("crossing compact hands focus from the band's control to its counterpart in the same group", async () => {
  const view = render(<Band compact={false} />);
  view.getByLabelText("How this tool works").focus();
  view.rerender(<Band compact />);
  await frame();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Show Situation");
});

// DRIVER-J4-FOCUS: focused Expand Systems at 620, widened to 1280, and focus fell to BODY.
// S7b: the expander is found by the pane it names, never by its words (a frame's own corner).
function Pane({ folded }: { folded: boolean }) {
  useKeepFocus(String(folded));
  return (
    <>
      {folded && <button aria-label="Turn the systems corner" data-expands="e-systems" />}
      <section data-pane-id="e-systems" aria-label="Systems" tabIndex={-1} hidden={folded}>
        <input aria-label="Search systems" />
      </section>
    </>
  );
}

test("a rail hands focus to its pane when the pane opens, and the pane to its rail when it folds", async () => {
  const view = render(<Pane folded />);
  view.getByLabelText("Turn the systems corner").focus();
  view.rerender(<Pane folded={false} />);
  await frame();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Systems");
  view.getByLabelText("Search systems").focus();
  view.rerender(<Pane folded />);
  await frame();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Turn the systems corner");
});
