// @vitest-environment jsdom
import { testAdmission } from "../shell/route-address.test-support";
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { oneName } from "@pe/web-kernel/route/typed-route";
import { routeAddress, type PageTargetReading } from "@pe/agent-contracts";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { workFingerprintSchema } from "@pe/agent-contracts";
import { mountTypedRoute } from "../shell/typed-mount";
import { module as bindRoute } from "./route";
import { afterEach, expect, test, vi } from "vite-plus/test";

const stream = vi.hoisted(() => ({ subscribe: vi.fn().mockReturnValue(() => {}) }));
vi.mock("../host/resource-stream", () => ({ peReadings: stream }));
vi.mock("#/host/resource-state", () => ({
  useInventory: () => ({ state: "absent" }),
  previousOf: () => undefined,
  // The sessions pass through, so a test names its own open documents.
  inventoryOf: (sessions: unknown) => sessions ?? [],
}));

import { BindBody } from "./mount";

afterEach(cleanup);

test("the Bind viewer carries the Page query from the shell URL into the iframe", () => {
  const address = routeAddress("bind");
  const link = address.link({ page: oneName("todo"), view: true, query: { walk: "1", x: "2" } });
  const page = address.read(Object.fromEntries(new URL(link, "http://host").searchParams)).page;
  const ctx = {
    page: { read: () => page },
    value: { state: "ready", value: null },
    verb: () => ({ run: vi.fn() }),
  };
  const screen = render(<BindBody ctx={ctx as never} />);
  expect(screen.getByTitle("Page todo").getAttribute("src")).toBe("/pages/todo/?walk=1&x=2");
});

/**
 * Drive 7, fix line 1: the host names a Page by its key (`page:@<pod>/pages/<page>`), the route by
 * its slug (`<pod>--<page>`). The body compared the two, so a 200 reading never drew.
 */
const reading: PageTargetReading = {
  page: "page:@snowdon-pipes/pages/tour",
  slot: "default",
  binding: { kind: "none" },
  resolution: { kind: "choose", reason: "missing" },
  document: null,
  write: null,
};
const mount = () => {
  stream.subscribe
    .mockReset()
    .mockImplementation((_reading: unknown, deliver: (frame: unknown) => void) => {
      deliver({ kind: "snapshot", value: reading });
      return () => {};
    });
  const ctx = {
    page: {
      read: () => ({ page: oneName("snowdon-pipes--tour"), view: false, query: {}, fragment: "" }),
    },
    value: { state: "ready", value: null },
    verb: () => ({ run: vi.fn() }),
  };
  return render(<BindBody ctx={ctx as never} />);
};

test("a chosen Page's target draws from its Reading without a press, though the host names the Page by its key", async () => {
  const screen = mount();
  expect(await screen.findByText("choose: missing")).toBeTruthy();
  expect(screen.queryByText("no reading yet")).toBeNull();
  expect(stream.subscribe).toHaveBeenCalledWith(
    { kind: "page-target", slug: "snowdon-pipes--tour", opening: { target: null, session: null } },
    expect.any(Function),
  );
});

test.each(["target", "session"] as const)(
  "same-slug Bind navigation follows the new %s",
  (change) => {
    const target = fixtureDocumentKey("S/A");
    const a = { target, session: "S" };
    const b = { ...a, [change]: change === "target" ? fixtureDocumentKey("S/B") : "T" };
    const stop = vi.fn();
    stream.subscribe.mockReset().mockReturnValue(stop);
    const address = routeAddress("bind");
    const run = vi.fn();
    const at = (query: Record<string, string>, view = true) => {
      const href = address.link({ page: oneName("snowdon-pipes--tour"), view, query });
      const page = address.read(Object.fromEntries(new URL(href, "http://host").searchParams)).page;
      return (
        <BindBody ctx={{ page: { read: () => page }, value: {}, verb: () => ({ run }) } as never} />
      );
    };
    const snapshot = (title: string, key = target) => ({
      kind: "snapshot",
      value: {
        ...reading,
        document: { key, title },
        resolution: { kind: "resolved", target: { kind: "document", key } },
        write: { kind: "human" },
      },
    });
    const ui = render(at(a));
    const fromA = stream.subscribe.mock.calls[0]![1];
    act(() => fromA(snapshot("Opening A")));
    expect(ui.getByText("Opening A")).toBeTruthy();
    ui.rerender(at(b));
    expect(ui.queryByText("Opening A")).toBeNull();
    expect(stop).toHaveBeenCalledOnce();
    expect(stream.subscribe).toHaveBeenLastCalledWith(
      { kind: "page-target", slug: "snowdon-pipes--tour", opening: b },
      expect.any(Function),
    );
    const fromB = stream.subscribe.mock.calls[1]![1];
    act(() => {
      fromB(snapshot("Opening B", b.target));
      fromA({ kind: "failure", error: "Opening A closed" });
      fromA(snapshot("Opening A"));
    });
    expect(ui.getByText("Opening B")).toBeTruthy();
    ui.rerender(at({ ...b, walk: "2" }, false));
    expect(ui.getByTestId("pages-bind")).toBeTruthy();
    expect(ui.getByText("Opening B")).toBeTruthy();
    expect(ui.queryByText("Opening A closed")).toBeNull();
    expect(stream.subscribe).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
  },
);

/**
 * D9: a top-level Page open lands on view=true, and the Page's refusal says "Bind it from the chip".
 * The viewed Page draws that chip; its link reaches the picker, and the picker links back, both
 * with the Page's query intact. Mutant: drop `<PageBindingChip>` from the view branch of mount.tsx.
 */
test("D9: a viewed unbound Page shows its chip, the chip reaches the picker, and the picker returns with the query", () => {
  stream.subscribe
    .mockReset()
    .mockImplementation((_reading: unknown, deliver: (frame: unknown) => void) => {
      deliver({ kind: "snapshot", value: { ...reading, write: null } });
      return () => {};
    });
  const address = routeAddress("bind");
  const at = (link: string) => {
    const page = address.read(Object.fromEntries(new URL(link, "http://host").searchParams)).page;
    const ctx = {
      page: { read: () => page },
      value: { state: "ready", value: null },
      verb: () => ({ run: vi.fn() }),
    };
    return render(<BindBody ctx={ctx as never} />);
  };
  const viewed = address.link({
    page: oneName("snowdon-pipes--tour"),
    view: true,
    query: { walk: "1" },
    fragment: "p3",
  });
  const view = at(viewed);
  expect(view.getByLabelText("Page binding").textContent).toContain("unverified");
  expect(view.queryByTestId("pages-bind")).toBeNull();
  const toPicker = view.getByRole("link", { name: "Bind…" }).getAttribute("href")!;
  cleanup();
  const picker = at(toPicker);
  expect(picker.getByTestId("pages-bind")).toBeTruthy();
  expect(picker.queryByTitle("Page snowdon-pipes--tour")).toBeNull();
  expect(picker.getByRole("link", { name: "Back to the Page" }).getAttribute("href")).toBe(viewed);
});

/**
 * D9 on the live lane (drive f1/A): the chip's link drops `view=false` (a default), and a Place reads
 * an absent key from its memory, so inside the viewed Page the href alone settles on view=true again.
 * This mounts the real route over the real /bind search with the Place remembering view=true.
 * Mutant: drop `onBind` from the chip in mount.tsx (the click then only follows the href).
 */
test("D9: from a real /bind?view=true Place, one chip click draws the picker with the query intact", () => {
  stream.subscribe.mockReset().mockImplementation(() => () => {});
  const link = routeAddress("bind").link({
    page: oneName("pdrop--tour"),
    view: true,
    query: { walk: "1" },
  });
  let search = new URL(link, "http://host").searchParams;
  const listeners = new Set<() => void>();
  const go = (next: URLSearchParams) => {
    search = new URLSearchParams(next);
    listeners.forEach((l) => l());
  };
  const mount = mountTypedRoute(
    bindRoute,
    {
      admission: testAdmission,
      address: {
        read: () => new URLSearchParams(search),
        write: go,
        subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
      },
      fixture: null,
      target: { kind: "host" },
      work: { address: null },
      custody: { current: () => true },
    } as never,
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    { sources: {} },
  );
  // The pane's context, with the mount's own Page port; the picker read is not under test.
  const ctxOf = () => ({
    page: mount.page,
    value: { state: "ready", value: null },
    verb: () => ({ run: vi.fn() }),
  });
  try {
    const view = render(<BindBody ctx={ctxOf() as never} />);
    const chip = view.getByRole("link", { name: "Bind…" });
    expect(ctxOf().page.read().view).toBe(true);
    fireEvent.click(chip);
    expect(search.get("view")).toBe("false");
    expect(ctxOf().page.read()).toMatchObject({ view: false, query: { walk: "1" } });
    view.rerender(<BindBody ctx={ctxOf() as never} />);
    expect(view.getByTestId("pages-bind")).toBeTruthy();
    expect(view.queryByTitle("Page pdrop--tour")).toBeNull();
  } finally {
    mount.dispose();
  }
});

/**
 * D40 (drive f1/C2b): on a never-bound Page the pin's PUT went out with the target Reading still
 * pending, the form showed nothing for the seconds the host takes, and "Back to the Page" 82 ms later
 * reloaded the document and aborted it. This mounts the real route over the real /bind address.
 * Mutants: drop `binding` or `onBack` where mount.tsx hands them to the picker.
 */
test("D40: a pin pressed while the binding Reading is pending is sent once, says it is busy, and survives Back", async () => {
  stream.subscribe.mockReset().mockImplementation(() => () => {}); // the Reading never lands
  const link = routeAddress("bind").link({
    page: oneName("pdrop--tour"),
    view: false,
    query: { walk: "1" },
  });
  let search = new URL(link, "http://host").searchParams;
  const listeners = new Set<() => void>();
  const go = (next: URLSearchParams) => {
    search = new URLSearchParams(next);
    listeners.forEach((l) => l());
  };
  const mount = mountTypedRoute(
    bindRoute,
    {
      admission: testAdmission,
      address: {
        read: () => new URLSearchParams(search),
        write: go,
        subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
      },
      fixture: null,
      target: { kind: "host" },
      work: { address: null },
      custody: { current: () => true },
    } as never,
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    { sources: {} },
  );
  const ref = fixtureDocumentKey("S/brodie");
  let answer!: () => void;
  const run = vi.fn(
    () =>
      new Promise<null>((resolve) => {
        answer = () => resolve(null);
      }),
  );
  const value = {
    pages: [],
    inventory: {
      sessions: [
        {
          sessionId: "S",
          year: 2025,
          processId: 1,
          openDocuments: [
            {
              title: "Brodie",
              openId: "brodie",
              key: fixtureDocumentKey("S/brodie"),
              address: null,
            },
          ],
        },
      ],
    },
  };
  const ctxOf = () => ({
    page: mount.page,
    value: { state: "ready", value },
    verb: () => ({ run }),
  });
  try {
    const form = render(<BindBody ctx={ctxOf() as never} />);
    expect(form.getByText("no reading yet")).toBeTruthy();
    const option = () => form.getByRole("option", { name: /Brodie/ });
    fireEvent.click(option());
    expect(run, "the press is sent, not dropped").toHaveBeenCalledExactlyOnceWith({
      kind: "pinned",
      key: ref,
    });
    expect(form.getByTestId("pages-bind").getAttribute("aria-busy")).toBe("true");
    expect(form.getByRole("status").textContent).toContain("Binding…");
    expect(option().getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(option());
    expect(run, "an inert option sends nothing").toHaveBeenCalledOnce();
    // Back stays in this document (the click is taken, not followed), so the bind in flight lives.
    expect(fireEvent.click(form.getByRole("link", { name: "Back to the Page" }))).toBe(false);
    expect(ctxOf().page.read()).toMatchObject({ view: true, query: { walk: "1" } });
    await act(async () => {
      answer();
    });
    // The same body now draws the viewed Page; back at the picker it holds the answer it waited for.
    expect(form.getByTitle("Page pdrop--tour")).toBeTruthy();
    ctxOf().page.pose({ view: false }, "named");
    form.rerender(<BindBody ctx={ctxOf() as never} />);
    expect(form.getByRole("status").textContent).toContain("Bound.");
    expect(form.getByTestId("pages-bind").getAttribute("aria-busy")).toBeNull();
    expect(option().getAttribute("aria-disabled")).toBeNull();
  } finally {
    mount.dispose();
  }
});
