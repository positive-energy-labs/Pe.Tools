// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import { ListPopup } from "../src/components/lang/list-popup";

afterEach(cleanup);

test("a picker offers search after seven entries and caps its whole popup", async () => {
  const items = ["Supply", "Return", "Exhaust", "Intake", "Relief", "Transfer", "Makeup", "Smoke"];
  const picker = (options: string[]) => (
    <ListPopup
      anchor="trigger"
      trigger="Choose"
      open
      aria-label="Systems"
      items={options}
      keyOf={(item) => item}
      labelOf={(item) => item}
      row={(item) => ({ label: item })}
      empty="No systems"
    />
  );
  const view = render(picker(items.slice(0, 7)));
  expect(screen.queryByRole("combobox", { name: "Systems search" })).toBeNull();
  view.rerender(picker(items));
  const input = screen.getByRole("combobox", { name: "Systems search" });
  expect(input.closest<HTMLElement>("[data-list-popup]")?.style.maxHeight).toContain("50dvh");
  fireEvent.change(input, { target: { value: "smoke" } });
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
  expect(screen.getByRole("option", { name: "Smoke" })).toBeTruthy();
});

test("a note row reads beside its button: never an option, never refused, never picked", () => {
  const picked: string[] = [];
  let pressed = 0;
  render(
    <ListPopup
      anchor="trigger"
      trigger="Choose"
      open
      aria-label="Engines"
      items={["Sonnet", "Sign in to use your subscription."]}
      keyOf={(item) => item}
      labelOf={(item) => item}
      row={(item) =>
        item.endsWith(".")
          ? {
              label: item,
              note: true,
              persistentActions: true,
              actions: (
                <button type="button" onClick={() => (pressed += 1)}>
                  Sign in
                </button>
              ),
            }
          : { label: item }
      }
      onPick={(item) => picked.push(item)}
      empty="None"
    />,
  );
  expect(screen.getAllByRole("option").map((row) => row.textContent)).toEqual(["Sonnet"]);
  const note = screen
    .getByText("Sign in to use your subscription.")
    .closest<HTMLElement>(".dl-row")!;
  expect(note.getAttribute("aria-disabled")).toBeNull();
  expect(note.closest("[aria-disabled=true]")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  fireEvent.click(note);
  expect(pressed).toBe(1);
  expect(picked).toEqual([]);
});
