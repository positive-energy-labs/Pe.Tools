import { JSDOM } from "jsdom";
import { expect, test, vi } from "vite-plus/test";
import { pageLibrary } from "../src/pages-route.ts";

// Native lifts a strip WebView over the canvas from these messages alone (RibbonStripHost); a Page only uses the
// HTML popover attribute and, to act on what is on screen, pe.shown.
test("a strip Page names each popover opening, and only answers for the current opening count", async () => {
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
    // The HTML standard's order: beforetoggle at once, then the state, then toggle in a later task.
    const open = new Set<Element>();
    window.HTMLElement.prototype.togglePopover = function (this: HTMLElement, force?: boolean) {
      const next = force ?? !open.has(this);
      if (next === open.has(this)) return next;
      const newState = next ? "open" : "closed";
      this.dispatchEvent(Object.assign(new window.Event("beforetoggle"), { newState }));
      if (next) open.add(this);
      else open.delete(this);
      setTimeout(() => this.dispatchEvent(Object.assign(new window.Event("toggle"), { newState })));
      return next;
    };
    window.HTMLElement.prototype.hidePopover = function (this: HTMLElement) {
      this.togglePopover(false);
    };
    const tick = () => new Promise((ok) => setTimeout(ok, 5));
    window.eval(pageLibrary("/pages/pe.js")!);
    const pe = (window as unknown as { pe: { shown(el: Element): Promise<number> } }).pe;
    const menu = window.document.getElementById("menu")!;
    menu.getBoundingClientRect = () => ({ bottom: 239.4 }) as DOMRect;
    const answer = (kind: string, generation: unknown) =>
      native.dispatchEvent(new window.MessageEvent("message", { data: { kind, generation } }));
    const sent = () => native.postMessage.mock.calls.map(([message]) => message);

    menu.togglePopover(true);
    const shown = pe.shown(menu);
    await tick();
    expect(sent()).toEqual([{ kind: "pe.strip-extent", height: 240, generation: 1 }]);
    expect(observed.has(menu)).toBe(true);
    // Lifted: the root keeps the strip's height, so base.css's min-height: 100% does not re-center the Page.
    resize(240);
    expect(pinned()).toBe("68px");
    expect(sent()).toHaveLength(1);
    // Visible only once native says it placed this opening; an answer for another opening is ignored.
    answer("pe.strip-shown", 2);
    answer("pe.strip-collapsed", 0);
    await tick();
    expect(open.has(menu)).toBe(true);
    answer("pe.strip-shown", 1);
    await expect(shown).resolves.toBe(1);

    // Native drops it: the Page closes the opening, and tells native nothing more.
    resize(68);
    expect(pinned()).toBe("");
    answer("pe.strip-collapsed", 1);
    expect(open.has(menu)).toBe(false);
    expect(observed.has(menu)).toBe(false);
    await tick();
    expect(sent()).toHaveLength(1);

    // The Page's own close ends the opening through the extent; a late answer for it changes nothing.
    menu.togglePopover(true);
    const refused = pe.shown(menu);
    await tick();
    menu.togglePopover(false);
    await expect(refused).resolves.toBe(0);
    menu.togglePopover(true);
    await tick();
    expect(sent().slice(1)).toEqual([
      { kind: "pe.strip-extent", height: 240, generation: 2 },
      { kind: "pe.strip-extent", height: 0, generation: 2 },
      { kind: "pe.strip-extent", height: 240, generation: 3 },
    ]);
    answer("pe.strip-collapsed", 2);
    expect(open.has(menu)).toBe(true);
  } finally {
    window.close();
  }
});
