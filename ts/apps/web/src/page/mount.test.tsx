// @vitest-environment jsdom
// The Page frame (ADR 0062): an iframe of the Page's address, sandboxed, reloaded on a new target,
// and the one place a framed Page's refusal reaches the person.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { PageFrame, type PageFrameMessage } from "./mount";
import { navigatePage } from "./open";
import { peClient } from "#/host/pe-client";

const host = vi.hoisted(() => ({ surface: "web" }));
vi.mock("#/navigation/surface-host", () => ({ useSurfaceHost: () => host }));

vi.mock("./open", async (original) => ({
  ...(await original<typeof import("./open")>()),
  navigatePage: vi.fn(),
}));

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
  vi.stubGlobal("chrome", { webview: { postMessage } });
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

test("a Page frames its address sandboxed and reloads on a new target", () => {
  const props = { slug: "report", query: { scope: "all" }, fragment: "airflow" };
  const { rerender } = render(<PageFrame {...props} target="chadds" />);
  const first = screen.getByTitle("Page report") as HTMLIFrameElement;
  // The frame names this tab's runtime owner, so the person's navigation mints the Page's load
  // (ADR 0062 rule 7): a navigation sends no header.
  expect(first.getAttribute("src")).toBe(
    `/pages/report/@chadds/?scope=all&peRuntimeService=${import.meta.env.PE_RUNTIME_SERVICE}#airflow`,
  );
  expect(first.getAttribute("sandbox")).not.toContain("allow-same-origin");
  rerender(<PageFrame {...props} target="snowdon" />);
  const second = screen.getByTitle("Page report") as HTMLIFrameElement;
  // A new element, not a new src on the old one: the Page never changes document while it runs.
  expect(second).not.toBe(first);
  expect(second.getAttribute("src")).toContain("/@snowdon/");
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

test("only the current frame can open the Host-admitted destination", async () => {
  const pending = Promise.withResolvers<{ href: string }>();
  const call = vi.spyOn(peClient, "call").mockReturnValueOnce(pending.promise);
  const props = { slug: "report", query: {}, fragment: "" };
  const { rerender } = render(<PageFrame {...props} target="chadds" />);
  const frame = screen.getByTitle("Page report") as HTMLIFrameElement;
  const open = { pe: "page", kind: "open", ticket: "ticket", href: "/untrusted" };
  post(window, open);
  expect(call).not.toHaveBeenCalled();
  post(frame.contentWindow, open);
  expect(call).toHaveBeenCalledWith("page.open", {
    body: { slug: "report", target: "chadds", ticket: "ticket" },
  });
  rerender(<PageFrame {...props} target="snowdon" />);
  await act(async () => pending.resolve({ href: "/settings" }));
  expect(navigatePage).not.toHaveBeenCalled();
  call.mockResolvedValueOnce({ href: "/settings" });
  await act(async () =>
    post((screen.getByTitle("Page report") as HTMLIFrameElement).contentWindow, open),
  );
  expect(navigatePage).toHaveBeenCalledWith(new URL("/settings", location.href).href);
});

test("an in-frame load invalidates an outstanding Open reply", async () => {
  const pending = Promise.withResolvers<{ href: string }>();
  const call = vi.spyOn(peClient, "call").mockReturnValueOnce(pending.promise);
  render(<PageFrame slug="report" target="chadds" query={{}} fragment="" />);
  const frame = screen.getByTitle("Page report") as HTMLIFrameElement;
  const source = frame.contentWindow;
  post(source, { pe: "page", kind: "open", ticket: "ticket" });
  expect(call).toHaveBeenCalledOnce();
  act(() => frame.dispatchEvent(new Event("load")));
  expect(frame.contentWindow).toBe(source);
  await act(async () => pending.resolve({ href: "/settings" }));
  expect(navigatePage).not.toHaveBeenCalled();
});
