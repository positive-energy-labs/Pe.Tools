// @vitest-environment jsdom
// The Page frame (ADR 0062): an iframe of the Page's address, sandboxed, reloaded on a new target,
// and the one place a framed Page's refusal reaches the person.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { createMemoryHistory, type RouterHistory } from "@tanstack/react-router";
import { PublishedPage, PageFrame, type PageFrameMessage } from "./mount";

const navigation = vi.hoisted(() => ({ showPlace: vi.fn() }));
let history: RouterHistory;
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useRouter: () => ({ history }),
}));
vi.mock("#/shell/places-navigation", () => ({ useShellNavigation: () => navigation }));
const host = vi.hoisted(() => ({ surface: "web" }));
vi.mock("#/navigation/surface-host", () => ({ useSurfaceHost: () => host }));

beforeEach(() => {
  history = createMemoryHistory({ initialEntries: ["/page?thread=U", "/page?thread=T"] });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  host.surface = "web";
});

test("the pane relays focus only from its own opaque Page frame", () => {
  host.surface = "revit-pane";
  const postMessage = vi.fn();
  vi.stubGlobal("chrome", {
    webview: { postMessage, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  });
  render(<PageFrame slug="report" target={null} query={{}} fragment="" />);
  const frame = screen.getByTitle("Page report") as HTMLIFrameElement;
  post(window, { kind: "pe.focus-return" });
  post(frame.contentWindow, { kind: "pe.focus-return" });
  expect(postMessage).not.toHaveBeenCalled();
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        origin: "null",
        data: { kind: "pe.focus-return" },
      }),
    ),
  );
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ kind: "pe.focus-return" });
});

test("a native pane press returns only to the visible Page load that disclosed the control", () => {
  host.surface = "revit-pane";
  const nativeEvents = new EventTarget();
  const postMessage = vi.fn();
  vi.stubGlobal("chrome", {
    webview: {
      postMessage,
      addEventListener: nativeEvents.addEventListener.bind(nativeEvents),
      removeEventListener: nativeEvents.removeEventListener.bind(nativeEvents),
    },
  });
  const rect = new DOMRect(0, 0, 100, 100);
  vi.spyOn(HTMLIFrameElement.prototype, "getClientRects").mockReturnValue(
    Object.assign([rect], { item: () => rect }),
  );
  const { rerender } = render(<PageFrame slug="report" target="first" query={{}} fragment="" />);
  const frame = screen.getByTitle("Page report") as HTMLIFrameElement;
  const source = frame.contentWindow!;
  const delivered = vi.spyOn(source, "postMessage");
  const load = crypto.randomUUID();
  const control = {
    id: crypto.randomUUID(),
    key: "script:@witness/src/Witness.cs",
    name: "Write witness",
    input: {},
    mode: "full",
    sourceRevision: "a".repeat(64),
    document: { key: "first", fence: { incarnationId: "s1", openId: "open", keyEpoch: 0 } },
  };
  const presentation = { load, document: "first", controls: [control] };
  const disclose = (sender: Window) =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: sender,
          origin: "null",
          data: { kind: "pe.pane-presented", presentation },
        }),
      );
    });
  const intent = { id: crypto.randomUUID(), load, control };
  const press = (id: string, confirmation?: string) =>
    act(() => {
      nativeEvents.dispatchEvent(
        new MessageEvent("message", {
          data: {
            kind: "pe.pane-press",
            intent: { ...intent, load: id, ...(confirmation && { confirmation }) },
          },
        }),
      );
    });
  disclose(window);
  expect(postMessage).not.toHaveBeenCalled();
  disclose(source);
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ kind: "pe.pane-presented", presentation });
  press(crypto.randomUUID());
  expect(delivered).not.toHaveBeenCalled();
  press(load);
  expect(delivered).toHaveBeenCalledExactlyOnceWith({ kind: "pe.pane-press", intent }, "*");
  frame.hidden = true;
  press(load, crypto.randomUUID());
  expect(delivered).toHaveBeenCalledTimes(1);
  frame.hidden = false;

  rerender(<PageFrame slug="report" target="reopened" query={{}} fragment="" />);
  const replaced = (screen.getByTitle("Page report") as HTMLIFrameElement).contentWindow!;
  const deliveredToReplacement = vi.spyOn(replaced, "postMessage");
  press(load);
  expect(delivered).toHaveBeenCalledTimes(1);
  expect(deliveredToReplacement).not.toHaveBeenCalled();
});

const refusal: PageFrameMessage = {
  pe: "page",
  kind: "refusal",
  code: "stale-fence",
  door: "act",
  reason: "Chadds was reopened since this Page read it.",
  remedy: "Read it again.",
};
const post = (source: Window | null, data: unknown) =>
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  });

function beginOpen(source: Window | null) {
  const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null } as unknown as MessagePort;
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { pe: "page", kind: "begin-open" },
        source,
        ports: [port],
      }),
    ),
  );
  return {
    port,
    reply: (data: unknown) => act(() => port.onmessage?.(new MessageEvent("message", { data }))),
  };
}

test("a Page frames its address sandboxed and reloads on a new target", () => {
  const props = { slug: "report", query: { scope: "all" }, fragment: "airflow" };
  const { rerender } = render(<PageFrame {...props} target="chadds" />);
  const first = screen.getByTitle("Page report") as HTMLIFrameElement;
  // The frame names this tab's runtime owner, so the person's navigation mints the Page's load
  // (ADR 0062 rule 7): a navigation sends no header.
  expect(first.getAttribute("src")).toBe(
    `/pages/report/?scope=all&target=chadds&peRuntimeService=${import.meta.env.PE_RUNTIME_SERVICE}#airflow`,
  );
  expect(first.getAttribute("sandbox")).not.toContain("allow-same-origin");
  rerender(<PageFrame {...props} target="snowdon" />);
  const second = screen.getByTitle("Page report") as HTMLIFrameElement;
  // A new element, not a new src on the old one: the Page never changes document while it runs.
  expect(second).not.toBe(first);
  expect(second.getAttribute("src")).toContain("target=snowdon");
});

test("a framed Page's refusal shows as an alert; another window's message does not", () => {
  render(<PageFrame slug="report" target="chadds" query={{}} fragment="" />);
  const frame = screen.getByTitle("Page report") as HTMLIFrameElement;
  post(window, refusal);
  post(frame.contentWindow, { ...refusal, pe: "other" });
  expect(screen.queryByRole("alert")).toBeNull();
  post(frame.contentWindow, refusal);
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toBe("Chadds was reopened since this Page read it. Read it again.");
  expect(alert.dataset.refusalCode).toBe("stale-fence");
});

test("only the current frame can ask the owner to show a Place", () => {
  const props = { slug: "report", query: {}, fragment: "" };
  const { rerender } = render(<PageFrame {...props} target="chadds" />);
  const frame = screen.getByTitle("Page report") as HTMLIFrameElement;
  const revision = { incarnation: 1, epoch: 0, rev: 1 };
  const message = { kind: "show-place", place: "place-id", revision };
  expect(beginOpen(window).port.postMessage).not.toHaveBeenCalled();
  post(frame.contentWindow, { ...message, pe: "page" });
  const invalid = beginOpen(frame.contentWindow);
  invalid.reply({ ...message, revision: "invalid" });
  expect(navigation.showPlace).not.toHaveBeenCalled();
  const opening = beginOpen(frame.contentWindow);
  expect(opening.port.postMessage).toHaveBeenCalledExactlyOnceWith("ready");
  opening.reply(message);
  expect(navigation.showPlace).toHaveBeenCalledExactlyOnceWith(
    expect.any(Function),
    "place-id",
    revision,
    expect.any(Function),
  );
  const current = navigation.showPlace.mock.calls[0]![3];
  expect(current()).toBe(true);
  rerender(<PageFrame {...props} target="snowdon" />);
  expect(current()).toBe(false);
});

test("Back retires a held open from a Page frame that stays mounted", () => {
  render(<PageFrame slug="report" target="chadds" query={{}} fragment="" />);
  const frame = screen.getByTitle("Page report") as HTMLIFrameElement;
  expect(history.location.href).toBe("/page?thread=T");
  const held = beginOpen(frame.contentWindow);
  expect(held.port.postMessage).toHaveBeenCalledExactlyOnceWith("ready");
  act(() => history.back());
  expect(history.location.href).toBe("/page?thread=U");
  expect(screen.getByTitle("Page report")).toBe(frame);
  const reply = {
    kind: "show-place",
    place: "place-id",
    revision: { incarnation: 1, epoch: 0, rev: 1 },
  };
  held.reply(reply);
  expect(navigation.showPlace).not.toHaveBeenCalled();
  beginOpen(frame.contentWindow).reply(reply);
  expect(navigation.showPlace).toHaveBeenCalledTimes(1);
});

test("a Page whose folder is gone says so instead of framing the host's 404", () => {
  const draw = (pages: readonly { slug: string }[]) => (
    <PublishedPage slug="field-card" target={null} query={{}} fragment="" pages={pages} />
  );
  const { rerender } = render(draw([{ slug: "field-card" }]));
  expect(screen.getByTitle("Page field-card")).toBeTruthy();
  rerender(draw([]));
  expect(screen.queryByTitle("Page field-card")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Page field-card no longer exists.");
});
