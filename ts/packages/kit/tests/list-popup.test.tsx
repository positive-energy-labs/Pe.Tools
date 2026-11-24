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
