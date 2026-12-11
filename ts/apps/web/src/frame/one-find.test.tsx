// @vitest-environment jsdom
/**
 * One Find on its own wire: a fake `chrome.webview` answers `pe.op` reads with a small snapshot,
 * and the test reads back what the page posted. Proves the page side only; Pe.App is not here.
 */
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const host = vi.hoisted(() => ({ admitOp: vi.fn(), readOp: vi.fn() }));
vi.mock("#/frame/host-call", () => host);

// jsdom has no layout: the list's scroller reports a height so its virtual rows draw.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Object.defineProperty(HTMLElement.prototype, "clientHeight", {
  configurable: true,
  get(this: HTMLElement) {
    return this.hasAttribute("data-scroll") ? 600 : 0;
  },
});
const { BareFind, OneFind, clearFindSnapshotCache } = await import("./one-find");
const { emptyListSearch } = await import("@pe/host-contracts/agent/list-search");
const level = { ...emptyListSearch(), keywords: "level" };

const reads: Record<string, unknown> = {
  "revit.read.commands.list": {
    rows: [
      { id: "ID_LEVEL", title: "Level", path: "Architecture > Datum", canPost: true },
      { id: "ID_THIN", title: "Thin Lines", shortcut: "TL", canPost: true },
    ],
  },
  "revit.catalog.project-browser": {
    items: [
      {
        handle: { elementId: 31, label: "Level 1 Plan" },
        browserPath: { pathLabel: "Floor Plans" },
      },
    ],
  },
  "revit.catalog.loaded-families": {
    summary: { totalTypes: 1 },
    families: [
      {
        familyName: "Level Head",
        categoryName: "Annotation Symbols",
        types: [{ typeName: "12in", typeId: 77 }],
      },
    ],
  },
  "revit.context.recent-views": {
    views: [{ viewId: 9, title: "Mech Level 2", viewType: "FloorPlan" }],
  },
  "revit.resolve.references": {
    candidates: [
      { label: "Level mechanical unit", handle: { elementId: 1234, categoryName: "Levels" } },
    ],
  },
};
let posted: { kind: string; key?: string; request?: unknown }[] = [];
let listeners: ((event: { data: unknown }) => void)[] = [];
const deliver = (data: unknown) => act(() => listeners.forEach((hear) => hear({ data })));
const fence = { incarnationId: "revit-1", openId: "open-1", keyEpoch: 3 };
const session = "session-1";

beforeEach(() => {
  posted = [];
  listeners = [];
  (window as unknown as { chrome: unknown }).chrome = {
    webview: {
      addEventListener: (_: string, hear: (event: { data: unknown }) => void) =>
        listeners.push(hear),
      removeEventListener: (_: string, hear: (event: { data: unknown }) => void) =>
        (listeners = listeners.filter((other) => other !== hear)),
      postMessage: (message: { kind: string; id?: string; key?: string }) => {
        posted.push(message);
        if (message.kind === "pe.op" && message.key! in reads)
          queueMicrotask(() =>
            listeners.forEach((hear) =>
              hear({
                data: {
                  kind: "pe.op.result",
                  id: message.id,
                  ok: true,
                  verdict: "ok",
                  result: reads[message.key!],
                },
              }),
            ),
          );
      },
    },
  };
  host.admitOp.mockResolvedValue({ state: "succeeded", result: { symbolId: 77 } });
});
afterEach(() => {
  cleanup();
  clearFindSnapshotCache();
  delete (window as { chrome?: unknown }).chrome;
  vi.clearAllMocks();
});

async function shown() {
  const user = userEvent.setup();
  render(<BareFind />);
  expect(posted).toContainEqual({ kind: "pe.find.ready" });
  await deliver({ kind: "pe.find.show", seq: 1, docKey: "doc-1", fence, session });
  const field = screen.getByRole("searchbox");
  expect(document.activeElement).toBe(field);
  return { user, field };
}
const groupNames = () =>
  [...document.querySelectorAll(".pe-head .pe-title")].map((head) => head.textContent);
const lastOp = () => posted.filter((message) => message.kind === "pe.op").at(-1);

test("the empty query shows recent views; typing ranks the four Revit groups", async () => {
  const search = window.location.search;
  const { user, field } = await shown();
  expect(await screen.findByText("Mech Level 2")).toBeTruthy();
  expect(groupNames().join()).toMatch(/^Recent views/);
  expect(screen.queryByText("Level")).toBeNull();

  await user.type(field, "level");
  expect(await screen.findByText("Level mechanical unit")).toBeTruthy();
  expect(groupNames()).toEqual(["Commands", "Views", "Families", "Elements"]);
  expect(screen.queryByText("Thin Lines")).toBeNull();
  // W1B-2: Pe.App drops `pe.op` from any URL but exactly `/find`; nothing here may write the URL.
  expect(window.location.search).toBe(search);
});

test("a facet chip narrows to its group and toggles back", async () => {
  const { user, field } = await shown();
  await user.type(field, "level");
  await screen.findByText("Level mechanical unit");
  await user.click(screen.getByRole("button", { name: "Show only Families" }));
  expect(groupNames()).toEqual(["Families"]);
  await user.click(screen.getByRole("button", { name: "Show only Families" }));
  expect(groupNames()).toHaveLength(4);
});

test("Enter on Place matching families opens the Families facet with the input still focused", async () => {
  const { user, field } = await shown();
  await user.type(field, "Place matching families");
  await screen.findByText("Place matching families");
  expect(screen.getByText("1 loaded family type")).toBeTruthy();

  await user.keyboard("{Enter}");
  expect(groupNames()).toEqual(["Families"]);
  expect((field as HTMLInputElement).value).toBe("");
  expect(document.activeElement).toBe(field);
  expect(host.admitOp).not.toHaveBeenCalled();

  await user.keyboard("{Enter}");
  expect(host.admitOp).toHaveBeenCalledWith(
    "revit.apply.family.place",
    { symbolId: 77 },
    {
      key: "doc-1",
      fence,
      session,
    },
  );
});

test("an exact element ID remains findable when the resolved label does not contain it", async () => {
  const { user, field } = await shown();
  await user.type(field, "1234");
  expect(await screen.findByText("Level mechanical unit")).toBeTruthy();
  await user.keyboard("{Enter}");
  expect(lastOp()).toMatchObject({
    key: "revit.context.navigate",
    request: { elementIds: [1234] },
  });
});

test("Enter runs the top row; a pressed row runs its own group's verb on the right door", async () => {
  const { user, field } = await shown();
  await user.type(field, "level");
  await screen.findByText("Level mechanical unit");
  await user.keyboard("{Enter}");
  expect(lastOp()).toMatchObject({
    key: "revit.apply.command.execute",
    request: { commandId: "ID_LEVEL" },
  });

  await user.click(screen.getByText("Level 1 Plan"));
  expect(lastOp()).toMatchObject({ key: "revit.context.navigate", request: { viewId: 31 } });

  await user.click(screen.getByText("Level mechanical unit"));
  expect(lastOp()).toMatchObject({
    key: "revit.context.navigate",
    request: { elementIds: [1234] },
  });

  // Placing a family writes the model: journaled on Host, and the overlay leaves first.
  posted = [];
  await user.click(screen.getByText("Level Head: 12in"));
  expect(host.admitOp).toHaveBeenCalledWith(
    "revit.apply.family.place",
    { symbolId: 77 },
    {
      key: "doc-1",
      fence,
      session,
    },
  );
  expect(posted).toEqual([{ kind: "pe.focus-return" }]);
});

test("a native refusal stays on the sheet", async () => {
  const { user, field } = await shown();
  await user.type(field, "thin");
  await screen.findByText("Thin Lines");
  const post = window.chrome!.webview as unknown as {
    postMessage: (m: { kind: string; id?: string }) => void;
  };
  const send = post.postMessage;
  post.postMessage = (message) => {
    send(message);
    if (message.kind === "pe.op")
      queueMicrotask(() =>
        listeners.forEach((hear) =>
          hear({
            data: {
              kind: "pe.op.result",
              id: message.id,
              ok: false,
              verdict: "refused",
              error: { code: "Held", message: "Revit holds Thin Lines right now." },
            },
          }),
        ),
      );
  };
  await user.keyboard("{Enter}");
  // A refusal is a status line, not an alert: it touched nothing.
  const line = (await screen.findByText("Revit holds Thin Lines right now.")).closest("output");
  expect(line?.getAttribute("data-outcome")).toBe("refused");
});

test("an unknown outcome renders as an error alert, not a refusal", async () => {
  const { user, field } = await shown();
  await user.type(field, "thin");
  await screen.findByText("Thin Lines");
  const post = window.chrome!.webview as unknown as {
    postMessage: (m: { kind: string; id?: string }) => void;
  };
  const send = post.postMessage;
  post.postMessage = (message) => {
    send(message);
    if (message.kind === "pe.op")
      queueMicrotask(() =>
        listeners.forEach((hear) =>
          hear({
            data: {
              kind: "pe.op.result",
              id: message.id,
              ok: false,
              verdict: "unknown",
              error: { code: "ReceiptUnavailable", message: "Revit may have run the operation." },
            },
          }),
        ),
      );
  };
  await user.keyboard("{Enter}");
  const alert = await screen.findByRole("alert");
  expect(alert.getAttribute("data-outcome")).toBe("error");
  expect(alert.textContent).toContain("Revit may have run the operation.");
});

test("Esc posts pe.focus-return and never touches the URL", async () => {
  const search = window.location.search;
  const { user } = await shown();
  await user.keyboard("{Escape}");
  expect(posted.at(-1)).toEqual({ kind: "pe.focus-return" });
  posted = [];
  await user.tab(); // the rows
  await user.tab();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Show only Commands");
  await user.keyboard("{Escape}");
  expect(posted).toEqual([{ kind: "pe.focus-return" }]);
  expect(within(document.body).queryByRole("dialog")).toBeNull();
  expect(window.location.search).toBe(search);
});

test("W1-P1: reopening registered OneFind caches catalog reads for the same open lifetime", async () => {
  const catalogKeys = new Set([
    "revit.read.commands.list",
    "revit.catalog.project-browser",
    "revit.catalog.loaded-families",
  ]);
  const catalogCalls = () =>
    posted.filter((message) => message.kind === "pe.op" && catalogKeys.has(message.key ?? ""));

  const first = render(
    <OneFind
      label="Find across the app"
      target={{ key: "doc-1", fence, session }}
      show={1}
      query={level}
      onQuery={() => {}}
      onEscape={() => {}}
      onDone={() => {}}
    />,
  );
  expect(await screen.findByText("Level 1 Plan")).toBeTruthy();
  expect(catalogCalls()).toHaveLength(3);

  // Close and reopen on the same docKey: zero repeat catalog fetches.
  first.unmount();
  posted = [];
  const second = render(
    <OneFind
      label="Find across the app"
      target={{ key: "doc-1", fence, session }}
      show={2}
      query={level}
      onQuery={() => {}}
      onEscape={() => {}}
      onDone={() => {}}
    />,
  );
  expect(await screen.findByText("Level 1 Plan")).toBeTruthy();
  expect(catalogCalls()).toHaveLength(0);

  // Reopening the same document under a different fence fetches fresh catalog reads.
  second.unmount();
  posted = [];
  render(
    <OneFind
      label="Find across the app"
      target={{ key: "doc-1", fence: { ...fence, openId: "open-2" }, session }}
      show={3}
      query={level}
      onQuery={() => {}}
      onEscape={() => {}}
      onDone={() => {}}
    />,
  );
  expect(await screen.findByText("Level 1 Plan")).toBeTruthy();
  expect(catalogCalls()).toHaveLength(3);
});
