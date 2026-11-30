import { JSDOM } from "jsdom";
import { expect, test, vi } from "vite-plus/test";
import { pageLibrary } from "../src/pages-route.ts";

// Native lifts a strip WebView over the canvas from these messages alone (RibbonStripHost.Lift); a Page only uses
// the HTML popover attribute.
test("a strip Page reports how far its open popovers reach and closes them when native drops it", () => {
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
    window.eval(pageLibrary("/pages/pe.js")!);
    const menu = window.document.getElementById("menu")!;
    menu.getBoundingClientRect = () => ({ bottom: 239.4 }) as DOMRect;
    const toggle = (newState: string) =>
      menu.dispatchEvent(Object.assign(new window.Event("toggle"), { newState }));
    menu.hidePopover = vi.fn(() => toggle("closed"));

    toggle("open");
    expect(native.postMessage.mock.calls).toEqual([[{ kind: "pe.strip-extent", height: 240 }]]);
    expect(observed.has(menu)).toBe(true);

    native.dispatchEvent(
      new window.MessageEvent("message", { data: { kind: "pe.strip-collapsed" } }),
    );
    expect(menu.hidePopover).toHaveBeenCalledOnce();
    expect(observed.has(menu)).toBe(false);
    // Native already dropped the WebView, so the close says nothing more.
    expect(native.postMessage).toHaveBeenCalledOnce();

    toggle("open");
    toggle("closed");
    expect(native.postMessage.mock.calls.slice(1)).toEqual([
      [{ kind: "pe.strip-extent", height: 240 }],
      [{ kind: "pe.strip-extent", height: 0 }],
    ]);
  } finally {
    window.close();
  }
});
