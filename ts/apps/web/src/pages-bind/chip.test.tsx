// @vitest-environment jsdom
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { PageTargetReading } from "@pe/agent-contracts";
import { oneName } from "@pe/web-kernel/route/typed-route";
type Frame = { kind: string; key: string; value?: unknown; error?: string };
/** The tab's one stream, stood in: the chip holds one `page-target` key on it. */
const stream = vi.hoisted(() => ({
  requests: [] as unknown[],
  send: (_frame: Frame) => {},
}));
vi.mock("#/host/resource-stream", () => ({
  peReadings: {
    subscribe: (request: unknown, listener: (frame: Frame) => void) => {
      stream.requests.push(request);
      stream.send = listener;
      return () => {};
    },
  },
}));
import { BindBody } from "./mount";

const writes: PageTargetReading = {
  page: "page:@pages/todo",
  slot: "default",
  binding: { kind: "pinned", key: fixtureDocumentKey("S/A") },
  resolution: {
    kind: "resolved",
    target: { kind: "document", key: fixtureDocumentKey("S/A") },
  },
  document: { key: fixtureDocumentKey("S/A"), title: "MEP" },
  write: { kind: "human" },
};
async function renderChip(entry = "/") {
  vi.stubGlobal("scrollTo", vi.fn());
  const ctx = {
    page: { read: () => ({ page: oneName("todo"), view: true, query: {}, fragment: "" }) },
    value: {},
  };
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <BindBody ctx={ctx as never} /> }),
    history: createMemoryHistory({ initialEntries: [entry] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  stream.requests.length = 0;
});
/** The bind link carries the Page as its subject: one `name` SubjectRef, `name:["todo"]` (slice 10). */
const PAGE = "%7B%22kind%22%3A%22ids%22%2C%22ids%22%3A%5B%22name%3A%5B%5C%22todo%5C%22%5D%22%5D%7D";
test("a Page pin names its document and preserves the viewer URL in its Bind link", async () => {
  await renderChip("/?target=project%3Aclinic&work=work-a");
  expect(stream.requests).toEqual([
    { kind: "page-target", slug: "todo", opening: { target: null, session: null } },
  ]);
  act(() => stream.send({ kind: "snapshot", key: "k", value: writes }));
  expect(await screen.findByText("MEP")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("link", { name: "Bind…" }).getAttribute("href")).toBe(
    `/bind?page=${PAGE}&work=work-a&target=project%3Aclinic`,
  );
});
test("access-061/062: a disconnected Page reading immediately stops naming its document", async () => {
  await renderChip();
  act(() => stream.send({ kind: "snapshot", key: "k", value: writes }));
  await screen.findByText("MEP");
  expect(screen.getByRole("link", { name: "Bind…" }).getAttribute("href")).toBe(
    `/bind?page=${PAGE}`,
  );
  act(() => stream.send({ kind: "stale", key: "k" }));
  await waitFor(() => expect(screen.queryByText("MEP")).toBeNull());
  expect(screen.getByText("unverified")).toBeTruthy();
});
test("W34: a discovery expiry shows the host's words, and the next served reading names the document again", async () => {
  await renderChip();
  const words =
    "Pod discovery exceeded 5000 ms listing G:/Pods. Try again when the folder is available.";
  act(() => stream.send({ kind: "failure", key: "k", error: words }));
  expect((await screen.findByRole("status")).textContent).toBe(words);
  expect(screen.getByText("unverified")).toBeTruthy();
  // The host asks discovery again by itself and serves the Reading on the same subscription.
  act(() => stream.send({ kind: "snapshot", key: "k", value: writes }));
  expect(await screen.findByText("MEP")).toBeTruthy();
  expect(screen.queryByText("unverified")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(stream.requests).toHaveLength(1);
});
test("D24, ADR 0043: a person's pin that writes names its document, never the bare kind", async () => {
  await renderChip();
  const pinned: PageTargetReading = {
    ...writes,
    binding: { kind: "pinned", key: fixtureDocumentKey("S/A") },
    write: { kind: "human" },
  };
  act(() => stream.send({ kind: "snapshot", key: "k", value: pinned }));
  expect(await screen.findByText("MEP")).toBeTruthy();
  expect(screen.queryByText("human")).toBeNull();
});
