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
    let focused = true; // JSDOM reports no focus; model the focused strip Page
    window.document.hasFocus = () => focused;
    window.eval(pageLibrary("/pages/pe.js")!);
    const menu = window.document.getElementById("menu")!;
    let reach = 239.4;
    // pe.js calls the platform prototypes (never the element's own properties), so the fakes live there.
    window.Element.prototype.getBoundingClientRect = () => ({ bottom: reach }) as DOMRect;
    const toggle = (newState: string) =>
      menu.dispatchEvent(Object.assign(new window.Event("toggle"), { newState }));
    const hidePopover = vi.fn(() => toggle("closed"));
    window.HTMLElement.prototype.hidePopover = hidePopover;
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
    focused = false;
    window.dispatchEvent(new window.Event("blur"));
    expect(hidePopover).toHaveBeenCalledOnce();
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

// review-popover-6 #4: the browser queues a popover's toggle event, so a Page can lose focus between showing a popover
// and that event. Blur closes every open popover, registered or not, and an open that arrives unfocused is closed,
// so an unfocused Page never reports a positive height.
test("blur closes a popover whose toggle has not arrived, and a toggle-open while unfocused never reports a height", () => {
  // "after": the toggle was queued before the blur; "refocused": and arrives once focus is back. "unfocused": a popover
  // shown after the Page lost focus.
  for (const order of ["before", "after", "refocused", "unfocused"] as const) {
    const { window } = new JSDOM(
      // review-popover-7 #1: a stray `popover` attribute on SVG (no hidePopover) must not stop the blur sweep.
      '<meta name="pe-native-view" content="admitted" data-surface="revit-strip"><svg popover="manual"></svg><div id="menu" popover="manual"></div>',
      {
        url: "http://127.0.0.1:5180/pages/toolbar/?target=A&session=S1",
        runScripts: "outside-only",
      },
    );
    try {
      const heights: number[] = [];
      const native = Object.assign(new window.EventTarget(), {
        postMessage: (message: { kind: string; height: number }) => heights.push(message.height),
      });
      Object.assign(window, {
        chrome: { webview: native },
        ResizeObserver: class {
          observe() {}
          unobserve() {}
        },
        Response,
        Headers,
        Request,
      });
      Object.defineProperty(window, "crypto", { value: globalThis.crypto });
      let focused = true;
      window.document.hasFocus = () => focused;
      window.eval(pageLibrary("/pages/pe.js")!);
      // review-popover-8 #1: a menu adopted from another frame fails this realm's instanceof but must still close.
      const foreign = new JSDOM('<div id="menu" popover="manual"></div>', {
        url: "http://127.0.0.1:5180/",
        runScripts: "outside-only",
      }).window;
      window.document
        .getElementById("menu")!
        .replaceWith(window.document.adoptNode(foreign.document.getElementById("menu")!));
      const menu = window.document.getElementById("menu")!;
      // Checked through `unknown` so the guard does not narrow `menu` for the rest of the test.
      if ((menu as unknown) instanceof window.HTMLElement)
        throw new Error("fixture: menu must come from another realm");
      // review-popover-9 #1: a form's named controls shadow the element's own methods (`<input name="hidePopover">`).
      for (const name of ["hasAttribute", "hidePopover", "getBoundingClientRect"])
        Object.defineProperty(menu, name, { value: foreign.document.createElement("input") });
      let open = true; // showPopover has run; its toggle event is queued
      // pe.js calls the platform prototypes, so the fakes live there; like the browser, SVG has no popover API.
      window.Element.prototype.getBoundingClientRect = () =>
        ({ bottom: open ? 240 : 0 }) as DOMRect;
      const toggle = (newState: string) =>
        menu.dispatchEvent(Object.assign(new window.Event("toggle"), { newState }));
      window.HTMLElement.prototype.hidePopover = function (this: Element) {
        if (this !== menu) throw new TypeError("Illegal invocation");
        if (!open) return;
        open = false;
        toggle("closed"); // in the browser, queued; here, at once
      };

      if (order === "before") toggle("open");
      if (order === "unfocused") open = false;
      focused = false;
      window.dispatchEvent(new window.Event("blur"));
      if (order === "unfocused") open = true; // a late answer shows the list
      if (order === "refocused") focused = true;
      if (order !== "before") toggle("open"); // the queued event arrives after the blur

      expect({ order, open, last: heights.at(-1) ?? 0 }).toEqual({ order, open: false, last: 0 });
      expect(heights).toEqual(order === "before" ? [240, 0] : []);
    } finally {
      window.close();
    }
  }
});
