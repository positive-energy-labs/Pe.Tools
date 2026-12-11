// @vitest-environment jsdom
/**
 * Bare `/find` is Pe.App's embedded overlay only (Revit 2025+). Opened in a plain browser it has no
 * `chrome.webview` and so no `pe.find.show`: it must read nothing, even when the Host reports exactly
 * one active Revit document, because that document is not proof of who opened the page.
 */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const host = vi.hoisted(() => ({ admitOp: vi.fn(), readOp: vi.fn() }));
vi.mock("#/frame/host-call", () => host);
vi.mock("#/host/environment-state", async (real) => ({
  ...(await real<typeof import("#/host/environment-state")>()),
  useInventory: () => ({
    state: "ready",
    observation: {
      sessions: [
        {
          sessionId: "s1",
          connected: true,
          openDocumentCount: 1,
          openDocuments: [{ key: "k", title: "A", isActive: true, isFamilyDocument: false }],
        },
      ],
    },
  }),
}));

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const { BareFind } = await import("./one-find");

beforeEach(() => {
  delete (window as unknown as { chrome?: unknown }).chrome;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test("bare /find outside the WebView reads nothing, even with one active document reported", async () => {
  render(<BareFind />);
  // Past the element search's 150 ms pause and any read a mount would start.
  await act(() => new Promise((done) => setTimeout(done, 300)));
  expect(host.readOp).not.toHaveBeenCalled();
  expect(host.admitOp).not.toHaveBeenCalled();
});
