import { JSDOM } from "jsdom";
import { expect, test, vi } from "vite-plus/test";
import { pageLibrary } from "../src/pages-route.ts";

// Native lifts a strip WebView over the canvas from this one message (StripPopover.Apply): the latest height the
// Page's open popovers reach, 0 when none is open. Native never answers; a close starts in the Page, on blur.
test("a strip Page reports how far its open popovers reach, and closes them itself when it loses focus", () => {
  const { window } = new JSDOM(
    '<meta name="pe-native-view" content="admitted" data-surface="revit-strip"><div id="menu" popover></div>',
    { url: "http://127.0.0.1:5180/pages/toolbar/?target=A&session=S1", runScripts: "outside-only" },
  );
  try {
    const native = Object.assign(new window.EventTarget(), { postMessage: vi.fn() });
    const observed = new Set<Element>();
    class ResizeObserver {
      observe = (el: Element) => observed.add(el);
      unobserve = (el: Element) => observed.delete(el);
    }
    Object.assign(window, {
      chrome: { webview: native },
      ResizeObserver,
      Response,
      Headers,
      Request,
    });
    Object.defineProperty(window, "crypto", { value: globalThis.crypto });
    let height = 68;
    Object.defineProperty(window, "innerHeight", { get: () => height });
    const resize = (to: number) => {
      height = to;
      window.dispatchEvent(new window.Event("resize"));
    };
    const pinned = () => window.document.documentElement.style.getPropertyValue("min-height");
    window.eval(pageLibrary("/pages/pe.js")!);
    const menu = window.document.getElementById("menu")!;
    let reach = 239.4;
    menu.getBoundingClientRect = () => ({ bottom: reach }) as DOMRect;
    const toggle = (newState: string) =>
      menu.dispatchEvent(Object.assign(new window.Event("toggle"), { newState }));
    menu.hidePopover = vi.fn(() => toggle("closed"));
    const sent = () => native.postMessage.mock.calls.map(([message]) => message);

    toggle("open");
    expect(sent()).toEqual([{ kind: "pe.strip-extent", height: 240 }]);
    expect(observed.has(menu)).toBe(true);
    // Lifted: the root keeps the strip's height, so base.css's min-height: 100% does not re-center the Page.
    resize(240);
    expect(pinned()).toBe("68px");
    expect(sent()).toHaveLength(1);
    // The latest reach replaces the last.
    reach = 299.2;
    resize(300);
    expect(sent().at(-1)).toEqual({ kind: "pe.strip-extent", height: 300 });

    // Losing focus (a canvas click, another tab, Alt+Tab) closes the Page's popovers, which reports 0.
    window.dispatchEvent(new window.Event("blur"));
    expect(menu.hidePopover).toHaveBeenCalledOnce();
    expect(observed.has(menu)).toBe(false);
    expect(sent().at(-1)).toEqual({ kind: "pe.strip-extent", height: 0 });
    resize(68);
    expect(pinned()).toBe("");
    // Native sends nothing the Page acts on.
    native.dispatchEvent(
      new window.MessageEvent("message", { data: { kind: "pe.strip-collapsed" } }),
    );
    expect(sent()).toHaveLength(3);
  } finally {
    window.close();
  }
});
