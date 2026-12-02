// @vitest-environment jsdom
// The Page frame (ADR 0062): an iframe of the Page's address, sandboxed, reloaded on a new target,
// and the one place a framed Page's refusal reaches the person.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { subjectCode } from "@pe/agent-contracts/subject-ref";
import { PageBody, PageFrame, type PageFrameMessage } from "./mount";
import type { PageContext } from "./route";

const navigation = vi.hoisted(() => ({ showPlace: vi.fn() }));
vi.mock("#/shell/places-navigation", () => ({ useShellNavigation: () => navigation }));
const host = vi.hoisted(() => ({ surface: "web" }));
vi.mock("#/navigation/surface-host", () => ({ useSurfaceHost: () => host }));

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
  const message = { pe: "page", kind: "show-place", place: "place-id", revision };
  post(window, message);
  post(frame.contentWindow, { ...message, revision: "invalid" });
  expect(navigation.showPlace).not.toHaveBeenCalled();
  post(frame.contentWindow, message);
  expect(navigation.showPlace).toHaveBeenCalledExactlyOnceWith(
    "place-id",
    revision,
    expect.any(Function),
  );
  const current = navigation.showPlace.mock.calls[0]![2];
  expect(current()).toBe(true);
  rerender(<PageFrame {...props} target="snowdon" />);
  expect(current()).toBe(false);
});

test("a Page whose folder is gone says so instead of framing the host's 404", () => {
  const ctx = (pages: { slug: string }[]) =>
    ({
      target: null,
      page: {
        read: () => ({
          page: { kind: "ids", ids: [subjectCode({ keyKind: "name", key: ["field-card"] })] },
          query: {},
          fragment: "",
        }),
      },
      value: { value: { pages: pages.map((page) => ({ ...page, title: "", needs: "none" })) } },
    }) as unknown as PageContext;
  const { rerender } = render(<PageBody ctx={ctx([{ slug: "field-card" }])} />);
  expect(screen.getByTitle("Page field-card")).toBeTruthy();
  rerender(<PageBody ctx={ctx([])} />);
  expect(screen.queryByTitle("Page field-card")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Page field-card no longer exists.");
});
