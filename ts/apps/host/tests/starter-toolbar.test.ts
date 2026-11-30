import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { expect, it } from "vite-plus/test";
import { pageLibrary } from "../src/pages-route.ts";

const source = await readFile(
  new URL(
    "../../../../examples/pods/starter-toolbar/pages/quick-command/index.html",
    import.meta.url,
  ),
  "utf8",
);
const target = {
  kind: "document",
  key: "C:/model.rvt",
  session: "s1",
  fence: { incarnationId: "s1", openId: "open", keyEpoch: 0 },
};
type Row = {
  key: string;
  kind: string;
  icon: { image: string };
  title: string;
  description: string;
  needs: string;
  availability?: { state: string; reason?: string };
};
const row = (id: string, title: string): Row => ({
  key: `revit:${id}`,
  kind: "revit",
  icon: { image: `/pe/revit-icons/${id}.png` },
  title,
  description: title,
  needs: "document",
});
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((ok) => setTimeout(ok, 5));
  expect(check()).toBe(true);
};
const settle = () => new Promise((ok) => setTimeout(ok, 60));

/**
 * The exact Page and pe.js in JSDOM. `strip` adds the Revit strip marker, so pe.js speaks the popover protocol to
 * `native` and the Page's matches are visible only when native says so. `gate(query)` holds that search's answer and
 * `actGate` holds act replies until released.
 */
function quickCommand({ strip = false } = {}) {
  const rows = [row("ID_WALL", "Wall"), row("ID_WINDOW", "Window")];
  const gates = new Map<string, PromiseWithResolvers<void>>();
  let actGate: PromiseWithResolvers<void> | null = null;
  let exactLookups = 0;
  const acts: { key: string }[] = [];
  const dom = new JSDOM(
    (strip ? '<meta name="pe-native-view" content="admitted" data-surface="revit-strip">' : "") +
      source.slice(0, source.lastIndexOf("<script>")),
    { url: "http://127.0.0.1:5180/pages/starter/", runScripts: "outside-only" },
  );
  const { window } = dom;
  const { document } = window;
  window.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), window.location.href);
    if (url.pathname.endsWith("/target"))
      return Response.json({ resolution: { kind: "resolved", target } });
    if (url.pathname === "/pe/capabilities") {
      const key = url.searchParams.get("key");
      if (key) {
        exactLookups++;
        return Response.json({ capabilities: rows.filter((r) => r.key === key) });
      }
      expect(url.searchParams.get("kind")).toBe("revit");
      await gates.get(url.searchParams.get("query") ?? "")?.promise;
      return Response.json({ capabilities: structuredClone(rows) });
    }
    if (url.pathname.endsWith("/act")) {
      const body = JSON.parse(String(init.body));
      acts.push(body);
      await actGate?.promise;
      return Response.json({ kind: "posted", commandId: body.key.slice(6) });
    }
    return new Response(null, { status: 404 });
  };
  const native = Object.assign(new window.EventTarget(), {
    sent: [] as Record<string, unknown>[],
    postMessage(message: Record<string, unknown>) {
      this.sent.push(message);
    },
  });
  class ResizeObserver {
    observe() {}
    unobserve() {}
  }
  Object.assign(window, {
    Response,
    Headers,
    Request,
    ResizeObserver,
    chrome: { webview: native },
  });
  Object.defineProperty(window, "crypto", { value: globalThis.crypto });
  // Chromium keeps document focus when a field blurs; JSDOM reports none, so model the browser.
  document.hasFocus = () => true;
  // JSDOM has no popover API. Model the HTML standard's order: beforetoggle fires at once, the state (and
  // :popover-open) changes at once, and the toggle event is queued for a later task.
  const shown = new Set<Element>();
  window.HTMLElement.prototype.togglePopover = function (this: HTMLElement, force?: boolean) {
    const open = force ?? !shown.has(this);
    if (open !== shown.has(this)) {
      const newState = open ? "open" : "closed";
      this.dispatchEvent(Object.assign(new window.Event("beforetoggle"), { newState }));
      if (open) shown.add(this);
      else shown.delete(this);
      setTimeout(() => this.dispatchEvent(Object.assign(new window.Event("toggle"), { newState })));
    }
    return open;
  };
  window.HTMLElement.prototype.hidePopover = function (this: HTMLElement) {
    this.togglePopover(false);
  };
  const matches = window.Element.prototype.matches;
  window.Element.prototype.matches = function (this: Element, selector: string) {
    return selector === ":popover-open" ? shown.has(this) : matches.call(this, selector);
  };
  window.eval(pageLibrary("/pages/pe.js")!);
  window.eval(source.slice(source.lastIndexOf("<script>") + 8, source.lastIndexOf("</script>")));

  const input = document.querySelector<HTMLInputElement>("[data-pe-focus]")!;
  const list = document.querySelector<HTMLElement>("#matches")!;
  list.getBoundingClientRect = () => ({ bottom: 240 }) as DOMRect;
  const options = () => [...list.querySelectorAll<HTMLElement>("pe-do")];
  return {
    window,
    document,
    input,
    list,
    rows,
    acts,
    native,
    lookups: () => exactLookups,
    gate(query: string) {
      const held = Promise.withResolvers<void>();
      gates.set(query, held);
      return held;
    },
    holdActs() {
      actGate = Promise.withResolvers<void>();
      return actGate;
    },
    type(value: string) {
      input.value = value;
      input.dispatchEvent(new window.Event("input"));
    },
    key(name: string) {
      input.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true }));
    },
    options,
    titles: () => options().map((el) => el.querySelector("span:nth-child(2)")?.textContent),
    selected: () =>
      options()
        .filter((el) => el.getAttribute("aria-selected") === "true")
        .map((el) => el.getAttribute("key")),
    open: () => shown.has(list),
    ran: () => acts.map((act) => act.key),
    focusReturns: () => native.sent.filter((m) => m.kind === "pe.focus-return").length,
    extents: () => native.sent.filter((m) => m.kind === "pe.strip-extent"),
    answer(kind: "pe.strip-shown" | "pe.strip-collapsed", generation: unknown) {
      native.dispatchEvent(new window.MessageEvent("message", { data: { kind, generation } }));
    },
  };
}

it("J7 deterministic: the starter command line filters, chooses and posts through the shared <pe-do>", async () => {
  const page = quickCommand();
  const slow = page.gate("wa");
  page.input.focus();
  page.type("wa");
  page.type("win");
  await until(() => page.options().filter((el) => el.dataset.state === "ready").length === 2);
  // D2: each row is the pe.find answer's own row, ready with its title and icon; no per-row catalog read.
  expect(page.lookups()).toBe(0);
  expect([page.open(), page.input.getAttribute("aria-expanded")]).toEqual([true, "true"]);
  // D8: each row is one option, the listbox's selectable item, with no nested button or Tab stop.
  expect(page.options().map((el) => el.getAttribute("role"))).toEqual(["option", "option"]);
  expect(page.list.querySelector("button, [tabindex]")).toBeNull();
  const first = page.options()[0];
  slow.resolve();
  await settle();
  expect(page.options()[0]).toBe(first);
  expect(page.titles()).toEqual(["Wall", "Window"]);
  expect(page.list.querySelector("img")?.getAttribute("src")).toBe("/pe/revit-icons/ID_WALL.png");

  // Arrow keys move the highlight; Enter runs it once the matches are visible.
  await settle();
  page.key("ArrowDown");
  expect(page.selected()).toEqual(["revit:ID_WINDOW"]);
  expect(page.input.getAttribute("aria-activedescendant")).toBe(page.options()[1].id);
  page.key("Enter");
  await until(() => page.acts.length === 1);
  expect(page.acts[0]).toMatchObject({
    key: "revit:ID_WINDOW",
    expectedDocument: { key: target.key, fence: target.fence },
  });
  // A run that succeeded clears the line, closes the dropdown and hands the keyboard to the drawing.
  await until(() => page.input.value === "");
  expect([page.options(), page.open(), page.focusReturns()]).toEqual([[], false, 1]);

  // D3: Enter while the newest answer is pending is held, then runs on that answer once it is visible.
  const pending = page.gate("wal");
  page.input.focus();
  page.type("wal");
  page.key("Enter");
  expect(page.ran()).toEqual(["revit:ID_WINDOW"]);
  pending.resolve();
  await until(() => page.acts.length === 2);
  expect(page.ran()).toEqual(["revit:ID_WINDOW", "revit:ID_WALL"]);
  await until(() => page.input.value === "");

  // Escape clears the line; pe.js returns the keyboard to the drawing.
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  page.key("Escape");
  expect([page.input.value, page.options(), page.open()]).toEqual(["", [], false]);
  expect(page.focusReturns()).toBe(3);
  expect(page.acts).toHaveLength(2);
  expect(page.lookups()).toBe(0);
  page.window.close();
});

it("D1: a closed or out-of-date list cannot be chosen, by Enter or by a click", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  await settle();
  // The close is checked when Enter is pressed, before its toggle event arrives.
  page.list.togglePopover(false);
  expect([page.options(), page.input.getAttribute("aria-expanded"), page.input.value]).toEqual([
    [],
    "false",
    "wa",
  ]);
  page.key("Enter");
  await settle();
  expect(page.acts).toHaveLength(0);
  // Coming back to the words asks again.
  page.input.blur();
  page.input.focus();
  await until(() => page.options().length === 2 && page.open());
  await settle();

  // A click on rows the newer words have not answered yet does nothing: the old rows only hold the place.
  const newer = page.gate("win");
  page.type("win");
  page.options()[0].click();
  await settle();
  expect(page.acts).toHaveLength(0);
  newer.resolve();
  await settle();
  // A click on a current, visible row runs it through the same path as Enter.
  page.options()[1].click();
  await until(() => page.acts.length === 1);
  expect(page.ran()).toEqual(["revit:ID_WINDOW"]);

  // A held Enter is dropped when the keyboard leaves before the answer.
  await until(() => page.input.value === "");
  const held = page.gate("wi");
  page.input.focus();
  page.type("wi");
  page.key("Enter");
  page.input.blur();
  held.resolve();
  await until(() => page.options().length === 2);
  await settle();
  expect(page.acts).toHaveLength(1);
  page.window.close();
});

it("review-popover-3 #1: on a Revit strip a held Enter waits until Revit shows the matches over the canvas", async () => {
  const page = quickCommand({ strip: true });
  const pending = page.gate("wal");
  page.input.focus();
  page.type("wal");
  page.key("Enter");
  pending.resolve();
  await until(() => page.options().length === 2 && page.extents().length > 0);
  await settle();
  // Open in the page and its extent sent, but not yet placed by Revit: nothing runs.
  const [extent] = page.extents();
  expect(extent).toMatchObject({ height: 240, generation: expect.any(Number) });
  expect(page.acts).toHaveLength(0);
  // An answer for another opening changes nothing.
  page.answer("pe.strip-shown", (extent.generation as number) + 1);
  await settle();
  expect(page.acts).toHaveLength(0);
  page.answer("pe.strip-shown", extent.generation);
  await until(() => page.acts.length === 1);
  expect(page.ran()).toEqual(["revit:ID_WALL"]);
  page.window.close();
});

it("review-popover-3 #1: when Revit refuses to show the matches, the held Enter never runs", async () => {
  const page = quickCommand({ strip: true });
  const pending = page.gate("wal");
  page.input.focus();
  page.type("wal");
  page.key("Enter");
  pending.resolve();
  await until(() => page.extents().length > 0);
  page.answer("pe.strip-collapsed", page.extents()[0].generation);
  expect([page.open(), page.options()]).toEqual([false, []]);
  await settle();
  expect(page.acts).toHaveLength(0);
  // The Page's own close after Revit's refusal needs no answer from Revit.
  expect(page.extents()).toHaveLength(1);
  page.window.close();
});

it("review-popover-3 #2: a refreshed answer keeps the highlighted command", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wi");
  await until(() => page.options().length === 2);
  page.key("ArrowDown");
  expect(page.selected()).toEqual(["revit:ID_WINDOW"]);
  page.rows[1].title = "Window: Placed";
  page.type("win");
  await until(() => page.titles()[1] === "Window: Placed");
  expect(page.selected()).toEqual(["revit:ID_WINDOW"]);
  // Only when the highlighted command leaves the matches does the highlight go to the first available one.
  page.rows.splice(1, 1);
  page.type("wind");
  await until(() => page.options().length === 1);
  expect(page.selected()).toEqual(["revit:ID_WALL"]);
  page.window.close();
});

it("review-popover-3 #2: a receipt for an earlier query does not clear newer typing", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  await settle();
  const reply = page.holdActs();
  page.key("Enter");
  await until(() => page.acts.length === 1);
  page.type("win");
  await until(() => page.list.getAttribute("aria-busy") === null);
  reply.resolve();
  await until(() => page.options()[0].dataset.state === "succeeded");
  await settle();
  expect([page.input.value, page.open(), page.options().length, page.focusReturns()]).toEqual([
    "win",
    true,
    2,
    0,
  ]);
  page.window.close();
});

it("review-popover-3 #3: a late collapse for an earlier opening does not close a newer one", async () => {
  const page = quickCommand({ strip: true });
  page.input.focus();
  page.type("wa");
  await until(() => page.extents().length === 1);
  const first = page.extents()[0].generation;
  page.answer("pe.strip-shown", first);
  // The Page closes its own list (one letter), then opens a newer one before Revit's late collapse arrives.
  page.type("w");
  expect(page.extents()[1]).toEqual({ kind: "pe.strip-extent", height: 0, generation: first });
  page.type("wa");
  await until(() => page.extents().length === 3);
  expect(page.extents()[2].generation).not.toBe(first);
  page.answer("pe.strip-collapsed", first);
  await settle();
  expect([page.open(), page.options().length, page.input.value]).toEqual([true, 2, "wa"]);
  page.window.close();
});

it("review-popover-3 #4: an unavailable match is a disabled option carrying its reason", async () => {
  const page = quickCommand();
  page.rows[0].availability = { state: "unavailable", reason: "Not in a schedule view" };
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  await settle();
  const [wall, window] = page.options();
  expect([wall.getAttribute("role"), wall.getAttribute("aria-disabled")]).toEqual([
    "option",
    "true",
  ]);
  expect(wall.getAttribute("aria-label")).toBe("Wall");
  const reason = page.document.getElementById(wall.getAttribute("aria-describedby")!);
  expect(reason?.textContent).toBe("Not in a schedule view");
  expect(window.getAttribute("aria-disabled")).toBe("false");
  // The first available match is highlighted; the unavailable one runs neither by Enter nor by a click.
  expect(page.selected()).toEqual(["revit:ID_WINDOW"]);
  wall.click();
  page.key("ArrowUp");
  expect(page.selected()).toEqual(["revit:ID_WALL"]);
  page.key("Enter");
  await settle();
  expect(page.acts).toHaveLength(0);
  page.window.close();
});

it("D2 freshness: a plain <pe-do> reads the catalog whenever it is mounted; found rows are not a Page-wide cache", async () => {
  const page = quickCommand();
  const plain = page.document.createElement("pe-do");
  plain.setAttribute("key", "revit:ID_WALL");
  page.document.body.append(plain);
  await until(() => plain.dataset.state === "ready");
  expect(plain.querySelector("button")).not.toBeNull();
  plain.remove();
  page.rows[0].availability = { state: "unavailable", reason: "Not in this view" };
  page.document.body.append(plain);
  await until(() => plain.dataset.state === "refused");
  expect(page.lookups()).toBe(2);
  page.window.close();
});
