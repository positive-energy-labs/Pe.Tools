// @vitest-environment jsdom
/**
 * Render probes for model-written links: what Markdown actually draws. No image loads from
 * Markdown, anchors never nest, a link opens the address it shows, and hidden-character or
 * backslash addresses stay text.
 */
import { afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { createMemoryEntryHistory } from "@pe/web-kernel/shell/browser-address";
import { Markdown } from "./prose";
import { ProseSurfaceOf, type ProseSurface } from "./prose-links";

const HERE = "/families?thread=parent&turn=3";

beforeAll(() => {
  if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
});
afterEach(cleanup);

async function draw(text: string, surface: ProseSurface = { kind: "chat", environment: "env" }) {
  const history = createMemoryEntryHistory({ initialEntries: ["/?thread=previous", HERE] });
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
    ["pixel example.invalid", "https://example.invalid/pixel.png"],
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
    ["child audit", "/families?thread=child"],
    ["see docs example.invalid", "https://example.invalid/q.png"],
  ]);
});

test("a link opens exactly the address it shows", async () => {
  const place = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const { anchors, history } = await draw(
    `[child](t3-thread://v2/env/child) [Place](/page?place=${place}&target=x) [Versions](/versions?prompt=x#d)`,
  );
  const [child, page, versions] = anchors();
  expect(child!.getAttribute("href")).toBe("/families?thread=child");
  expect(page!.getAttribute("href")).toBe(`/page?place=${place}&thread=parent`);
  expect(versions!.getAttribute("href")).toBe("/versions?thread=parent");
  for (const anchor of [child!, page!, versions!]) {
    history.push(HERE);
    await waitFor(() => expect(history.location.href).toBe(HERE));
    const shown = anchor.getAttribute("href");
    fireEvent.click(anchor);
    await waitFor(() => expect(history.location.href).toBe(shown));
  }
});

test("a notice hands its links to the full window by their own address", async () => {
  const { anchors } = await draw("[child](t3-thread://v1/child) [Versions](/versions)", {
    kind: "notice",
  });
  expect(anchors().map((a) => a.getAttribute("href"))).toEqual(["/pea?thread=child", "/versions"]);
});

test("Back retires a Page link click while its push is held", async () => {
  const { anchors, history } = await draw("[Report](/pages/report)");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  const unblock = history.block({
    blockerFn: ({ action }) => {
      if (action !== "PUSH") return false;
      entered.resolve();
      return release.promise;
    },
  });
  try {
    const [page] = anchors();
    expect(page?.getAttribute("href")).toMatch(/^\/page\?/);
    fireEvent.click(page!);
    await entered.promise;
    await act(async () => history.back({ ignoreBlocker: true }));
    await act(async () => release.resolve(false));
    expect(history.location.href).toBe("/?thread=previous");
  } finally {
    release.resolve(false);
    unblock();
  }
});

test("hidden-character and backslash addresses are text; only clean text copies", async () => {
  const { container, anchors } = await draw(
    [
      "[report](</C:/scratch/a\u034Fb.json>)",
      // Markdown unescapes a doubled backslash once: the address holds one.
      String.raw`[foreign](<https://example.com\\@127.0.0.1/families>)`,
      "[mail](mailto:ops@example.com?subject=x)",
    ].join("\n\n"),
  );
  expect(anchors().map((a) => [a.textContent, a.getAttribute("href"), a.target])).toEqual([
    ["mail example.com", "mailto:ops@example.com", ""],
  ]);
  const codes = [...container.querySelectorAll("code")];
  expect(codes.map((code) => [code.textContent, code.getAttribute("role")])).toEqual([
    // Markdown hands both over percent-encoded; each shows as it arrived.
    ["/C:/scratch/a%CD%8Fb.json", null],
    ["https://example.com%5C@127.0.0.1/families", "button"],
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

// Every character that may hide or reorder text, by property, as the classifier's gate reads it.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u;

test("an outside link's words are drawn as written, and its real host always follows them", async () => {
  const { anchors } = await draw(
    [
      // The reviewer's three disguises: zero width, right-to-left override, Cyrillic look-alike.
      "[bank\u200B.com](https://evil.example)",
      "[\u202Emoc.knab//:sptth](https://evil.example)",
      "[раураl.com](https://evil.example)",
      // Ordinary names are never rewritten.
      "[README.md](https://evil.example/readme)",
      "[Pe.Revit.FamilyFoundry](https://evil.example/ff)",
      // In-app links get no host.
      "[Versions](/versions)",
    ].join("\n\n"),
  );
  const drawn = anchors().map((a) => {
    const host = a.querySelector("[data-link-host]");
    return {
      words: a.querySelector("bdi:not([data-link-host])")?.textContent ?? a.textContent,
      host: host?.textContent ?? null,
      // The chip is the anchor's last part, isolated left to right.
      last: host ? a.lastElementChild === host && host.getAttribute("dir") === "ltr" : null,
      hidden: HIDDEN.test(a.textContent ?? ""),
    };
  });
  expect(drawn).toEqual([
    { words: "bank.com", host: "evil.example", last: true, hidden: false },
    { words: "moc.knab//:sptth", host: "evil.example", last: true, hidden: false },
    { words: "раураl.com", host: "evil.example", last: true, hidden: false },
    { words: "README.md", host: "evil.example", last: true, hidden: false },
    { words: "Pe.Revit.FamilyFoundry", host: "evil.example", last: true, hidden: false },
    { words: "Versions", host: null, last: null, hidden: false },
  ]);
  // The words sit in their own isolate, so no override inside them reorders the chip.
  for (const anchor of anchors().slice(0, 5))
    expect(anchor.firstElementChild?.tagName, anchor.textContent!).toBe("BDI");
});

test("another local service on loopback draws as text, not a link", async () => {
  const { container, anchors } = await draw(
    "[recheck](http://localhost:5181/host/update?recheck=1) [ipv6](http://[::1]:5180/families)",
  );
  expect(anchors()).toEqual([]);
  expect([...container.querySelectorAll("code")].map((code) => code.textContent)).toEqual([
    "http://localhost:5181/host/update?recheck=1",
    // Markdown percent-encodes the brackets it hands over; the raw form is a classifier test.
    "http://%5B::1%5D:5180/families",
  ]);
});
