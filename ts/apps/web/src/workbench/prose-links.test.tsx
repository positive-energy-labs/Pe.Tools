// @vitest-environment jsdom
/**
 * Render probes for model-written links: what Markdown actually draws. No image loads from
 * Markdown, anchors never nest, a link opens the address it shows, and hidden-character or
 * backslash addresses stay text.
 */
import { afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Markdown } from "./prose";
import { ProseSurfaceOf, type ProseSurface } from "./prose-links";

const HERE = "/fans?thread=parent&turn=3";

beforeAll(() => {
  if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
});
afterEach(cleanup);

async function draw(text: string, surface: ProseSurface = { kind: "chat", environment: "env" }) {
  const history = createMemoryHistory({ initialEntries: [HERE] });
  const router = createRouter({
    history,
    routeTree: createRootRoute({
      component: () => (
        <ProseSurfaceOf value={surface}>
          <Markdown text={text} />
        </ProseSurfaceOf>
      ),
    }),
  });
  const view = render(<RouterProvider router={router} />);
  await waitFor(() => expect(view.container.querySelector(".prose")).not.toBeNull());
  const anchors = () => [...view.container.querySelectorAll("a")];
  return { ...view, history, anchors };
}

test("no Markdown image loads, a Page asset with a query included", async () => {
  const { container, anchors } = await draw(
    [
      "![chart](/pages/report/chart.png?v=2)",
      "![pixel](https://example.invalid/pixel.png)",
      "![inline](data:image/png;base64,AA==)",
    ].join("\n\n"),
  );
  expect(container.querySelectorAll("img")).toHaveLength(0);
  // A remote image is its link, labelled by its alt text; the others are text.
  expect(anchors().map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
    ["pixel", "https://example.invalid/pixel.png"],
  ]);
  expect(container.textContent).toContain("chart /pages/report/chart.png?v=2");
});

test("an image inside a link is the link's label; anchors never nest", async () => {
  const { container, anchors } = await draw(
    [
      "[![child audit](https://example.invalid/p.png)](t3-thread://v1/child)",
      "![see [docs](https://docs.example)](https://example.invalid/q.png)",
    ].join("\n\n"),
  );
  expect(container.querySelectorAll("a a, img")).toHaveLength(0);
  expect(anchors().map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
    ["child audit", "/fans?thread=child"],
    ["see docs", "https://example.invalid/q.png"],
  ]);
});

test("a link opens exactly the address it shows", async () => {
  const place = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const { anchors, history } = await draw(
    `[child](t3-thread://v2/env/child) [Place](/page?place=${place}&target=x) [Ducts](/duct-systems?prompt=x#d)`,
  );
  const [child, page, ducts] = anchors();
  expect(child!.getAttribute("href")).toBe("/fans?thread=child");
  expect(page!.getAttribute("href")).toBe(`/page?place=${place}&thread=parent`);
  expect(ducts!.getAttribute("href")).toBe("/duct-systems?thread=parent");
  for (const anchor of [child!, page!, ducts!]) {
    history.push(HERE);
    await waitFor(() => expect(history.location.href).toBe(HERE));
    const shown = anchor.getAttribute("href");
    fireEvent.click(anchor);
    await waitFor(() => expect(history.location.href).toBe(shown));
  }
});

test("a notice hands its links to the full window by their own address", async () => {
  const { anchors } = await draw("[child](t3-thread://v1/child) [Ducts](/duct-systems)", {
    kind: "notice",
  });
  expect(anchors().map((a) => a.getAttribute("href"))).toEqual([
    "/pea?thread=child",
    "/duct-systems",
  ]);
});

test("hidden-character and backslash addresses are text; only clean text copies", async () => {
  const { container, anchors } = await draw(
    [
      "[report](</C:/scratch/a\u034Fb.json>)",
      // Markdown unescapes a doubled backslash once: the address holds one.
      String.raw`[foreign](<https://example.com\\@127.0.0.1/fans>)`,
      "[mail](mailto:ops@example.com?subject=x)",
    ].join("\n\n"),
  );
  expect(anchors().map((a) => [a.textContent, a.getAttribute("href"), a.target])).toEqual([
    ["mail", "mailto:ops@example.com", ""],
  ]);
  const codes = [...container.querySelectorAll("code")];
  expect(codes.map((code) => [code.textContent, code.getAttribute("role")])).toEqual([
    // Markdown hands both over percent-encoded; each shows as it arrived.
    ["/C:/scratch/a%CD%8Fb.json", null],
    ["https://example.com%5C@127.0.0.1/fans", "button"],
  ]);
  expect(container.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();
});

test("footnotes jump within their message; other fragments are text", async () => {
  const scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
  const { anchors, history } = await draw("Claim[^1] and [elsewhere](#top).\n\n[^1]: Source.");
  const [marker, back] = anchors();
  expect(marker!.getAttribute("href")).toBe("#user-content-fn-1");
  expect(back!.getAttribute("href")).toBe("#user-content-fnref-1");
  expect(anchors().map((a) => a.textContent)).not.toContain("elsewhere");
  fireEvent.click(marker!);
  expect(scroll).toHaveBeenCalledTimes(1);
  expect((scroll.mock.contexts[0] as Element).id).toBe("user-content-fn-1");
  expect(history.location.href).toBe(HERE);
});

test("a link's words never name another address than the one it opens", async () => {
  const { anchors } = await draw(
    [
      "[https://a.example](https://b.example/x)",
      "[a.example](https://b.example)",
      "[www.a.example/login](https://b.example/login)",
      "[ops@a.example](mailto:ops@b.example)",
      "[![https://a.example](https://p.example/i.png)](https://b.example)",
      "[http://127.0.0.1:5180/fans](/duct-systems)",
      // Its own address, however spelled, and ordinary words, stay.
      "<https://same.example>",
      "[same.example/docs/](https://same.example/docs)",
      "[www.same.example](https://www.same.example/)",
      "[Duct systems](/duct-systems)",
    ].join("\n\n"),
  );
  expect(anchors().map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
    ["https://b.example/x", "https://b.example/x"],
    ["https://b.example/", "https://b.example/"],
    ["https://b.example/login", "https://b.example/login"],
    ["mailto:ops@b.example", "mailto:ops@b.example"],
    ["https://b.example/", "https://b.example/"],
    ["/duct-systems?thread=parent", "/duct-systems?thread=parent"],
    ["https://same.example", "https://same.example/"],
    ["same.example/docs/", "https://same.example/docs"],
    ["www.same.example", "https://www.same.example/"],
    ["Duct systems", "/duct-systems?thread=parent"],
  ]);
});
