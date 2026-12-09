// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  call: vi.fn(),
  subscriber: null as {
    fact?: (fact: { event: { kind: string; key: string } }) => void;
    gap?: () => void;
  } | null,
}));
vi.mock("#/host/pe-client", () => ({ peClient: { call: harness.call } }));
vi.mock("#/work/feed-client", () => ({
  feed: {
    subscribe: (subscriber: typeof harness.subscriber) => {
      harness.subscriber = subscriber;
      return () => {};
    },
  },
}));

import { ApertureCard } from "./aperture-card";

afterEach(() => {
  cleanup();
  harness.call.mockReset();
  harness.subscriber = null;
});

test("P46 hold #5: feed refresh preserves a dirty gateway draft even when persisted gateway changes, while updating a clean field", async () => {
  let saved = "https://saved-a.example.ts.net";
  harness.call.mockImplementation(async () => ({
    gateway: saved,
    from: "user",
    firmGateway: null,
    t3: true,
    reading: { state: "off" },
    lanes: [],
  }));

  render(<ApertureCard refusal={null} />);
  const input = screen.getByRole("textbox") as HTMLInputElement;
  await waitFor(() => expect(input.value).toBe(saved));

  // Clean field updates when persisted gateway changes externally (e.g. Undo or another tab).
  saved = "https://saved-b.example.ts.net";
  await act(async () => {
    harness.subscriber?.fact?.({ event: { kind: "reading", key: "settings.machine" } });
  });
  await waitFor(() => expect(input.value).toBe("https://saved-b.example.ts.net"));

  // Dirty draft is preserved across feed refreshes, even when persisted gateway changes again.
  const draft = "https://unsaved-draft.example.ts.net";
  fireEvent.change(input, { target: { value: draft } });
  expect(input.value).toBe(draft);

  await act(async () => {
    harness.subscriber?.fact?.({ event: { kind: "reading", key: "settings.machine" } });
  });
  expect(input.value).toBe(draft);

  saved = "https://saved-c.example.ts.net";
  await act(async () => {
    harness.subscriber?.fact?.({ event: { kind: "reading", key: "settings.machine" } });
  });
  await waitFor(() => expect(harness.call).toHaveBeenCalledTimes(4));
  expect(input.value).toBe(draft);
});

test("typing before initial aperture.get resolves keeps the draft and enables save once status arrives", async () => {
  let resolveInitial!: (value: unknown) => void;
  harness.call.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveInitial = resolve;
      }),
  );

  render(<ApertureCard refusal={null} />);
  const input = screen.getByRole("textbox") as HTMLInputElement;
  const typed = "https://typed-early.example.ts.net";
  fireEvent.change(input, { target: { value: typed } });
  expect(input.value).toBe(typed);

  await act(async () => {
    resolveInitial({
      gateway: null,
      from: null,
      firmGateway: null,
      t3: true,
      reading: { state: "unconfigured" },
      lanes: [],
    });
  });

  await waitFor(() => {
    const save = screen.getByRole("button", { name: /save and refresh/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
  });
  expect(input.value).toBe(typed);
});
