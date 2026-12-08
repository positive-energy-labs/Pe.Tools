// @vitest-environment jsdom
/**
 * Bare `/find` in an external browser (Revit 2023/2024 open it from the ribbon): no
 * `chrome.webview`, so no `pe.find.show`. The page reads the document from the Host's inventory
 * and its reads go to the Host door.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const host = vi.hoisted(() => ({ admitOp: vi.fn(), readOp: vi.fn() }));
vi.mock("#/shell/host-call", () => host);
const desk = vi.hoisted(() => ({ inventory: { state: "absent" } as unknown }));
vi.mock("#/host/resource-state", async (real) => ({
  ...(await real<typeof import("#/host/resource-state")>()),
  useInventory: () => desk.inventory,
}));

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const { BareFind } = await import("./one-find");

const reads: Record<string, unknown> = {
  "revit.read.commands.list": { rows: [{ id: "ID_LEVEL", title: "Level", canPost: true }] },
  "revit.catalog.project-browser": { items: [] },
  "revit.catalog.loaded-families": { families: [] },
  "revit.context.recent-views": {
    views: [{ viewId: 9, title: "Mech Level 2", viewType: "FloorPlan" }],
  },
};
const KEY = "path:c:/models/a.rvt";
const session = (sessionId: string, docs: { key: string; isActive: boolean }[]) => ({
  sessionId,
  connected: true,
  openDocumentCount: docs.length,
  openDocuments: docs.map((doc) => ({ ...doc, title: doc.key, isFamilyDocument: false })),
});
const ready = (...sessions: unknown[]) => ({ state: "ready", observation: { sessions } });

beforeEach(() => {
  delete (window as unknown as { chrome?: unknown }).chrome;
  host.readOp.mockImplementation(async (key: string) => reads[key]);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test("in a browser, the one active Revit document drives the reads and the rows show", async () => {
  desk.inventory = ready(session("s1", [{ key: KEY, isActive: true }]));
  render(<BareFind />);
  expect(await screen.findByText("Mech Level 2")).toBeTruthy();
  const keys = host.readOp.mock.calls.map(([key, , doc]) => [key, doc]);
  expect(keys).toContainEqual(["revit.context.recent-views", KEY]);
  expect(keys).toContainEqual(["revit.read.commands.list", KEY]);
});

test("in a browser, two Revits with active documents read nothing and say why", async () => {
  desk.inventory = ready(
    session("s1", [{ key: KEY, isActive: true }]),
    session("s2", [{ key: "path:c:/models/b.rvt", isActive: true }]),
  );
  render(<BareFind />);
  expect(await screen.findByText(/More than one Revit is open/)).toBeTruthy();
  expect(host.readOp).not.toHaveBeenCalled();
});
