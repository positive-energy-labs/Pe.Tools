import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { expect, it, vi } from "vite-plus/test";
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
const row = (id: string, title: string) => ({
  key: `revit:${id}`,
  kind: "revit",
  icon: { image: `/pe/revit-icons/${id}.png` },
  title,
  description: title,
  needs: "document",
});
const rows = [row("ID_WALL", "Wall"), row("ID_WINDOW", "Window")];
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((ok) => setTimeout(ok, 5));
  expect(check()).toBe(true);
};

it("J7 deterministic: the starter command line filters, chooses and posts through the shared <pe-do>", async () => {
  const slow = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const stale = Promise.withResolvers<void>();
  let exactLookups = 0;
  const acts: unknown[] = [];
  const native: unknown[] = [];
  const dom = new JSDOM(source.slice(0, source.lastIndexOf("<script>")), {
    url: "http://127.0.0.1:5180/pages/starter/",
    runScripts: "outside-only",
  });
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
      // The first, slower reply must never replace the newer words' matches.
      if (url.searchParams.get("query") === "wa") await slow.promise;
      if (url.searchParams.get("query") === "wal") await pending.promise;
      if (url.searchParams.get("query") === "wi") await held.promise;
      if (url.searchParams.get("query") === "wind") await stale.promise;
      return Response.json({ capabilities: rows });
    }
    if (url.pathname.endsWith("/act")) {
      acts.push(JSON.parse(String(init.body)));
      return Response.json({
        kind: "posted",
        commandId: JSON.parse(String(init.body)).key.slice(6),
      });
    }
    return new Response(null, { status: 404 });
  };
  Object.assign(window, { Response, Headers, Request });
  Object.defineProperty(window, "crypto", { value: globalThis.crypto });
  Object.assign(window, { chrome: { webview: { postMessage: (m: unknown) => native.push(m) } } });
  // Chromium keeps document focus when a field blurs; JSDOM reports none, so model the browser.
  document.hasFocus = () => true;
  // JSDOM has no popover API. Model the HTML standard's order: beforetoggle fires at once, the state (and
  // :popover-open) changes at once, and the toggle event is queued for a later task.
  const shownPopovers = new Set<Element>();
  window.HTMLElement.prototype.togglePopover = function (this: HTMLElement, force?: boolean) {
    const open = force ?? !shownPopovers.has(this);
    if (open !== shownPopovers.has(this)) {
      const newState = open ? "open" : "closed";
      this.dispatchEvent(Object.assign(new window.Event("beforetoggle"), { newState }));
      if (open) shownPopovers.add(this);
      else shownPopovers.delete(this);
      setTimeout(() => this.dispatchEvent(Object.assign(new window.Event("toggle"), { newState })));
    }
    return open;
  };
  const matches = window.Element.prototype.matches;
  window.Element.prototype.matches = function (this: Element, selector: string) {
    return selector === ":popover-open" ? shownPopovers.has(this) : matches.call(this, selector);
  };
  const dropdown = () => shownPopovers.has(document.querySelector("#matches")!);
  window.eval(pageLibrary("/pages/pe.js")!);
  window.eval(source.slice(source.lastIndexOf("<script>") + 8, source.lastIndexOf("</script>")));

  const input = document.querySelector<HTMLInputElement>("[data-pe-focus]")!;
  const type = (value: string) => {
    input.value = value;
    input.dispatchEvent(new window.Event("input"));
  };
  const key = (name: string) =>
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true }));
  const titles = () =>
    [...document.querySelectorAll<HTMLElement>("#matches pe-do")].map((el) => el.textContent);
  const list = document.querySelector<HTMLElement>("#matches")!;
  const ran = () => acts.map((act) => (act as { key: string }).key);
  input.focus();
  type("wa");
  type("win");
  await until(() => document.querySelectorAll('#matches pe-do[data-state="ready"]').length === 2);
  // D2: each row is the pe.find answer's own row, ready with its title and icon; no per-row catalog read.
  expect(exactLookups).toBe(0);
  expect([dropdown(), input.getAttribute("aria-expanded")]).toEqual([true, "true"]);
  expect([...list.querySelectorAll("button")].map((b) => b.tabIndex)).toEqual([-1, -1]);
  const shown = document.querySelector("#matches pe-do");
  slow.resolve();
  await new Promise((ok) => setTimeout(ok, 20));
  expect(document.querySelector("#matches pe-do")).toBe(shown);
  expect(titles()).toEqual(["Wall", "Window"]);
  expect(document.querySelector("#matches img")?.getAttribute("src")).toBe(
    "/pe/revit-icons/ID_WALL.png",
  );

  // D3: Enter while the newest answer is pending is held, then runs on that answer (not the stale rows).
  type("wal");
  key("Enter");
  expect([titles(), dropdown(), ran()]).toEqual([["Wall", "Window"], true, []]);
  pending.resolve();
  await until(() => acts.length === 1);
  expect(ran()).toEqual(["revit:ID_WALL"]);
  // A run that succeeded clears the line, closes the dropdown and hands the keyboard to the drawing.
  await until(() => input.value === "");
  expect([titles(), dropdown()]).toEqual([[], false]);
  expect(native).toEqual([{ kind: "pe.focus-return" }]);

  input.focus();
  type("win");
  await until(() => titles().length === 2);
  key("ArrowDown");
  expect(input.getAttribute("aria-activedescendant")).toBe("match-1");
  const chosen = document.querySelector<HTMLElement>("#match-1 pe-do")!;
  const click = vi.spyOn(chosen.querySelector("button")!, "click");
  const settled = Promise.withResolvers<CustomEvent>();
  chosen.addEventListener("pe-do", (event) => settled.resolve(event as CustomEvent), {
    once: true,
  });
  key("Enter");
  const { detail } = await settled.promise;
  expect(detail).toMatchObject({
    key: "revit:ID_WINDOW",
    state: "succeeded",
    receipt: { result: { kind: "posted", commandId: "ID_WINDOW" } },
  });
  expect(click).not.toHaveBeenCalled();
  expect(chosen.querySelector('[role="status"]')?.textContent).toBe("Done");
  expect(acts).toMatchObject([
    { key: "revit:ID_WALL" },
    { key: "revit:ID_WINDOW", expectedDocument: { key: target.key, fence: target.fence } },
  ]);
  expect(input.hasAttribute("aria-activedescendant")).toBe(false);

  // A click on a match the newer words have not answered yet does nothing: the old rows only hold the place.
  input.focus();
  type("win");
  await until(() => titles().length === 2 && dropdown());
  type("wind");
  document.querySelector<HTMLElement>("#matches pe-do > button")!.click();
  await new Promise((ok) => setTimeout(ok, 20));
  expect(acts).toHaveLength(2);
  stale.resolve();
  await new Promise((ok) => setTimeout(ok, 20));

  // D1: when Revit drops the dropdown (pe.js closes the popover), its hidden matches are forgotten, so Enter
  // cannot run one the person no longer sees; coming back to the words asks again.
  input.focus();
  type("wa");
  await until(() => titles().length === 2);
  // The close is checked when Enter is pressed, before its toggle event arrives.
  list.togglePopover(false);
  expect([titles(), input.getAttribute("aria-expanded"), input.value]).toEqual([[], "false", "wa"]);
  key("Enter");
  await new Promise((ok) => setTimeout(ok, 20));
  expect(acts).toHaveLength(2);
  input.blur();
  input.focus();
  await until(() => titles().length === 2 && dropdown());
  // A held Enter is dropped when the keyboard leaves before the answer (a tab switch or a canvas click).
  type("wi");
  key("Enter");
  input.blur();
  held.resolve();
  await until(() => titles().length === 2);
  await new Promise((ok) => setTimeout(ok, 20));
  expect(acts).toHaveLength(2);
  input.focus();

  key("Escape");
  expect([input.value, titles(), dropdown()]).toEqual(["", [], false]);
  expect(native).toEqual([
    { kind: "pe.focus-return" },
    { kind: "pe.focus-return" },
    { kind: "pe.focus-return" },
  ]);
  expect(acts).toHaveLength(2);
  expect(exactLookups).toBe(0);

  // D2 freshness: a plain <pe-do> reads the catalog whenever it is mounted; found rows are not a Page-wide cache.
  const plain = document.createElement("pe-do");
  plain.setAttribute("key", "revit:ID_WALL");
  document.body.append(plain);
  await until(() => plain.dataset.state === "ready");
  plain.remove();
  Object.assign(rows[0], { availability: { state: "unavailable", reason: "Not in this view" } });
  document.body.append(plain);
  await until(() => plain.dataset.state === "refused");
  expect(exactLookups).toBe(2);
});
