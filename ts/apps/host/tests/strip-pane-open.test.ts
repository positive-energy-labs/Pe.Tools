import { JSDOM } from "jsdom";
import { expect, test, vi } from "vite-plus/test";
import { pageLibrary } from "../src/pages-route.ts";

test.each([
  ["page:@project/pages/report", "page", "/page?place=report", true],
  ["route:settings.open", "tool", "/settings?place=settings", true],
  ["route:settings.open", "tool", "/settings?place=settings", "stale"],
] as const)("strip Do sends %s to the pane (%s, %s, %s)", async (key, kind, href, opened) => {
  const stripUrl = "http://127.0.0.1:5180/pages/toolbar/?target=A";
  const { window } = new JSDOM(
    '<meta name="pe-native-view" content="admitted" data-surface="revit-strip">',
    { url: stripUrl, runScripts: "outside-only" },
  );
  try {
    const pending = Promise.withResolvers<Response>();
    const native = Object.assign(new window.EventTarget(), { postMessage: vi.fn() });
    const popup = vi.fn();
    const fetch = vi.fn((input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input, stripUrl);
      const path = url.pathname;
      if (path.endsWith("/state") && url.searchParams.get("opening") === "1")
        return Response.json({ hostStart: crypto.randomUUID(), ticket: 1 });
      // The opening read (the summary call) names no opening; the Page's find door answers the row.
      if (path.endsWith("/call")) return Response.json({});
      if (path.endsWith("/find"))
        return Response.json({
          capabilities: [{ key, kind, title: key, needs: "nothing", icon: { glyph: "Wrench" } }],
          sources: {},
          diagnostics: [],
        });
      return pending.promise;
    });
    Object.assign(window, {
      Response,
      Headers,
      Request,
      fetch,
      open: popup,
      chrome: { webview: native },
    });
    Object.defineProperty(window, "crypto", { value: globalThis.crypto });
    window.eval(pageLibrary("/pages/pe.js")!);
    window.document.body.innerHTML = `<pe-do key="${key}"></pe-do>`;
    const element = window.document.querySelector<HTMLElement>("pe-do")!;
    const button = element.querySelector("button")!;
    const settled = Promise.withResolvers<unknown>();
    element.addEventListener("pe-do", (event) => settled.resolve(Reflect.get(event, "detail")));
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    button.click();
    await vi.waitFor(() =>
      expect(fetch.mock.calls.some(([url]) => String(url).includes("/act"))).toBe(true),
    );
    if (opened === "stale") element.setAttribute("key", "route:other.open");
    pending.resolve(Response.json({ kind: "opened", href }));
    if (opened === "stale") {
      await settled.promise;
      expect(native.postMessage).not.toHaveBeenCalled();
    } else {
      expect(await settled.promise).toMatchObject({ state: "succeeded" });
      expect(native.postMessage).toHaveBeenCalledExactlyOnceWith({ kind: "pe.pane-open", href });
      expect(element.textContent).toContain("Done");
    }
    expect(popup).not.toHaveBeenCalled();
    expect(window.location.href).toBe(stripUrl);
    expect(window.document.querySelector("pe-do")).toBe(element);
  } finally {
    window.close();
  }
});
