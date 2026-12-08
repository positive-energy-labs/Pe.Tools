// @vitest-environment jsdom
/**
 * Read waits for the scope pick to land (live 2026-12-08, D-FF-READY): a Read pressed 108 ms after
 * picking a family sent the pre-pick Work revision and was refused stale.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { FamiliesDrawContext } from "./route";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const { FamiliesMatrix } = await import("./matrix");
afterEach(cleanup);

test("Read families is held until the picked scope is saved", async () => {
  const user = userEvent.setup();
  let land!: () => void;
  const stage = vi.fn(() => new Promise<null>((resolve) => (land = () => resolve(null))));
  const run = vi.fn(async () => ({}));
  const ctx = {
    target: null,
    value: {
      value: {
        catalog: { families: [{ familyId: 7, familyName: "HeatRecoveryUnit" }] },
        categories: [],
        rows: [],
        facts: [],
        params: [],
        pivotRows: [],
        pivotFamilies: [],
        outcomes: [],
        editRefusal: null,
      },
    },
    cells: {
      doc: null,
      state: { state: "ready" },
      at: () => ({ stage, refusal: null }),
      edit: vi.fn(),
    },
    page: { read: () => ({ focus: "" }), pose: vi.fn() },
    verb: () => ({
      run,
      read: () => null,
      label: "x",
      pending: false,
      refusal: null,
      failure: null,
    }),
  } as unknown as FamiliesDrawContext;
  render(<FamiliesMatrix ctx={ctx} />);
  await user.click(screen.getByRole("option", { name: /HeatRecoveryUnit/ }));
  expect(stage).toHaveBeenCalledOnce();

  await user.click(screen.getByRole("button", { name: /^Read families/ }));
  expect(run).not.toHaveBeenCalled();

  await act(async () => land());
  await user.click(screen.getByRole("button", { name: /^Read families/ }));
  expect(run).toHaveBeenCalledOnce();
});
