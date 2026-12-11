// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { hostFetch } from "@pe/web-kernel/host/runtime";
import type { DocumentKey, HistoryPoint } from "@pe/host-contracts/agent";
import { RecordedPoints, type HistoryAddressPort } from "./history-rail";

vi.mock("@pe/web-kernel/host/runtime", () => ({ hostFetch: vi.fn() }));
vi.mock("#/route/url", () => ({
  browserAddress: () => new URL("http://localhost/fans"),
  useAddressVisit: () => () => ({ kind: "replace" as const }),
}));

const doc = "doc:test-model" as DocumentKey;

const addressPort = (): HistoryAddressPort => ({
  read: () => new URLSearchParams(),
  view: vi.fn(),
  subscribe: () => () => {},
});

const samplePoint: HistoryPoint = {
  id: "11111111-1111-4111-8111-111111111111",
  document: doc,
  at: 1_700_000_000_000,
  takingRange: { start: 0, end: 3 },
  reason: { kind: "captured" },
  history: {
    address: doc,
    poses: [{ instance: "fans.read", route: "fans", page: {}, href: "/fans" }],
    publications: [
      {
        subscription: "sub-1",
        instance: "fans.read",
        read: "fans.read",
        key: "k1",
        version: 1,
        evaluation: "eval-1",
        inputs: "inputs-1",
        taking: "taking-1",
        state: "current",
      },
    ],
  },
};

beforeEach(() => {
  vi.mocked(hostFetch).mockReset();
  // The list renders virtual rows against a measured scroll viewport. jsdom has no layout.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(192);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("RecordedPoints states plainly that capture is off when no points exist", async () => {
  vi.mocked(hostFetch).mockResolvedValueOnce(
    Response.json({ points: [], unavailable: [], problem: null, capturing: false }),
  );

  render(<RecordedPoints document={doc} route="fans" address={addressPort()} compare={false} />);

  await waitFor(() => {
    expect(screen.getByText("Capture off")).toBeTruthy();
  });
  expect(screen.getByText(/History recording is off in this version/i)).toBeTruthy();
  expect(screen.getByText(/Points you already have still open/i)).toBeTruthy();
  expect(screen.queryByText(/--capture-recording/i)).toBeNull();
  expect(screen.queryByRole("button", { name: /Capture/i })).toBeNull();
});

test("RecordedPoints shows existing recorded points alongside the capture-off state", async () => {
  vi.mocked(hostFetch).mockResolvedValueOnce(
    Response.json({
      points: [samplePoint],
      unavailable: [],
      problem: null,
      capturing: false,
    }),
  );

  render(<RecordedPoints document={doc} route="fans" address={addressPort()} compare={false} />);

  await waitFor(() => {
    expect(screen.getByText("Capture off")).toBeTruthy();
  });
  const link = await screen.findByRole("link", { name: "Captured" });
  expect(link.getAttribute("href")).toContain(`at=${samplePoint.id}`);
  expect(screen.queryByRole("button", { name: /Capture/i })).toBeNull();
});
