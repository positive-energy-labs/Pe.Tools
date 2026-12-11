// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { Roster } from "./calc/view.tsx";
import { SubjectDoor } from "@pe/web-kernel/shell/subject";
import fixture from "@pe/ducts-web/fixtures/fan-sheet.json";
import { ductsRosterResponseSchema } from "@pe/fans-contract/calc-read";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
// Virtual rows measure their scroller; jsdom has no layout.
Object.defineProperty(HTMLElement.prototype, "clientHeight", {
  configurable: true,
  get(this: HTMLElement) {
    return this.hasAttribute("data-scroll") ? 600 : 0;
  },
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test.each([0, 112])(
  "F3/F4 roster with %i ports exposes search and can open or clear All",
  (size) => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const rows = ductsRosterResponseSchema.parse(fixture.roster).rows;
    const door = {
      all: vi.fn(),
      clear: vi.fn(),
      toggle: vi.fn(),
      toggleRefusal: () => null,
      add: vi.fn(),
      remove: vi.fn(),
      select: vi.fn(),
      setActive: vi.fn(),
    };
    render(
      <SubjectDoor value={door}>
        <Roster
          props={{
            roster: Array.from({ length: size }, (_, portIndex) => ({
              ...rows[0]!,
              portIndex,
            })),
            picked: [],
            nameOf: String,
            open: vi.fn(),
            busy: false,
            loading: false,
          }}
        />
      </SubjectDoor>,
    );
    expect(screen.getByRole("searchbox", { name: "Search fans" })).toBeTruthy();
    // F4: the empty story is the table's own, drawn only at zero ports.
    expect(!!screen.queryByText("No fan ports on the roster")).toBe(size === 0);
    fireEvent.click(screen.getByRole("button", { name: "All fans" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear fans" }));
    expect(door.all).toHaveBeenCalledOnce();
    expect(door.clear).toHaveBeenCalledTimes(1);
  },
);

test("F3 keyboard selection still opens a fan through the roster's subject door", () => {
  const open = vi.fn();
  render(
    <Roster
      props={{
        roster: ductsRosterResponseSchema.parse(fixture.roster).rows.slice(0, 2),
        picked: [],
        nameOf: String,
        open,
        busy: false,
        loading: false,
      }}
    />,
  );
  const list = screen.getByRole("grid", { name: "fans" });
  list.focus();
  fireEvent.keyDown(list, { key: "ArrowDown" });
  fireEvent.keyDown(list, { key: "Enter" });
  expect(open).toHaveBeenCalledTimes(1);
});
