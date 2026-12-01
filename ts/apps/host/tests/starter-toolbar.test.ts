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
const settle = () => new Promise((ok) => setTimeout(ok, 30));

/**
 * The exact Page and pe.js in JSDOM. `gate(query)` holds that search's answer, `only(query, ...ids)` narrows it,
 * `holdActs()` holds act replies until released, `sources` is each answer's source status, `catalogChanged()`
 * pushes a capability change on the catalog stream, and `switchTo(openId)` binds the Page to another opening.
 */
function quickCommand() {
  const rows = [row("ID_WALL", "Wall"), row("ID_WINDOW", "Window")];
  const gates = new Map<string, PromiseWithResolvers<void>>();
  const picks = new Map<string, string[]>();
  let actGate: PromiseWithResolvers<void> | null = null;
  let eachAct: PromiseWithResolvers<void>[] | null = null;
  let exactLookups = 0;
  const searches: string[] = [];
  const acts: { key: string }[] = [];
  const sources: Record<string, { state: string; reason?: string }> = {
    "Revit commands": { state: "ready" },
  };
  const answer = (capabilities: Row[]) =>
    Response.json({
      capabilities: structuredClone(capabilities),
      sources: structuredClone(sources),
      diagnostics: [],
    });
  const streams: { url: string; onmessage?: (event: { data: string }) => void; closed: boolean }[] =
    [];
  let bound = target;
  const binding = () =>
    JSON.stringify({
      kind: "snapshot",
      value: { resolution: { kind: "resolved", target: bound } },
    });
  const live = () => streams.filter((stream) => !stream.closed);
  const dom = new JSDOM(source.slice(0, source.lastIndexOf("<script>")), {
    url: "http://127.0.0.1:5180/pages/starter/",
    runScripts: "outside-only",
  });
  const { window } = dom;
  const { document } = window;
  window.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), window.location.href);
    if (url.pathname.endsWith("/target"))
      return Response.json({ resolution: { kind: "resolved", target: bound } });
    if (url.pathname === "/pe/capabilities") {
      // Every lookup asks for all actions, with their sources' status.
      expect(url.searchParams.get("actions")).toBe("true");
      const key = url.searchParams.get("key");
      if (key) {
        exactLookups++;
        return answer(rows.filter((r) => r.key === key));
      }
      const query = url.searchParams.get("query") ?? "";
      searches.push(query);
      await gates.get(query)?.promise;
      const only = picks.get(query);
      return answer(only ? rows.filter((r) => only.includes(r.key)) : rows);
    }
    if (url.pathname.endsWith("/act")) {
      const body = JSON.parse(String(init.body));
      acts.push(body);
      await actGate?.promise;
      if (eachAct) {
        const own = Promise.withResolvers<void>();
        eachAct.push(own);
        await own.promise;
      }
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
  class EventSource {
    onmessage?: (event: { data: string }) => void;
    closed = false;
    constructor(readonly url: string) {
      streams.push(this);
    }
    addEventListener() {} // pe.js's own file-watch stream
    close() {
      this.closed = true;
    }
  }
  Object.assign(window, { Response, Headers, Request, EventSource, chrome: { webview: native } });
  Object.defineProperty(window, "crypto", { value: globalThis.crypto });
  // Chromium keeps document focus when a field blurs; JSDOM reports none, so model the browser.
  document.hasFocus = () => true;
  // JSDOM has no popover API: model togglePopover(force) and :popover-open.
  const shown = new Set<Element>();
  window.HTMLElement.prototype.togglePopover = function (this: HTMLElement, force?: boolean) {
    const open = force ?? !shown.has(this);
    if (open) shown.add(this);
    else shown.delete(this);
    return open;
  };
  window.eval(pageLibrary("/pages/pe.js")!);
  window.eval(source.slice(source.lastIndexOf("<script>") + 8, source.lastIndexOf("</script>")));

  const input = document.querySelector<HTMLInputElement>("[data-pe-focus]")!;
  const list = document.querySelector<HTMLElement>("#matches")!;
  const options = () => [...list.querySelectorAll<HTMLElement>("pe-do")];
  const option = (id: string) => options().find((el) => el.getAttribute("key") === `revit:${id}`)!;
  return {
    window,
    document,
    input,
    list,
    rows,
    acts,
    searches,
    lookups: () => exactLookups,
    sources,
    // The Page's own capability stream (opened once the page-target stream names the opening) reports a change.
    catalogChanged() {
      live()
        .find((stream) => stream.url.includes("page-target"))
        ?.onmessage?.({ data: binding() });
      const capabilities = live().find((stream) => stream.url.includes("capabilities"));
      expect(capabilities).toBeDefined();
      capabilities!.onmessage?.({ data: JSON.stringify({ kind: "snapshot", value: {} }) });
    },
    switchTo(openId: string) {
      bound = { ...target, fence: { ...target.fence, openId } };
      live()
        .find((stream) => stream.url.includes("page-target"))!
        .onmessage?.({ data: binding() });
    },
    gate(query: string) {
      const held = Promise.withResolvers<void>();
      gates.set(query, held);
      return held;
    },
    only(query: string, ...ids: string[]) {
      picks.set(
        query,
        ids.map((id) => `revit:${id}`),
      );
    },
    // Each act waits for its own release, in the order they were posted.
    holdEachAct() {
      eachAct = [];
      return eachAct;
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
    option,
    status: (id: string) => option(id)?.querySelector(".pe-do-status")?.textContent,
    titles: () => options().map((el) => el.querySelector("span:nth-child(2)")?.textContent),
    selected: () =>
      options()
        .filter((el) => el.getAttribute("aria-selected") === "true")
        .map((el) => el.getAttribute("key")),
    open: () => shown.has(document.querySelector("#drop")!),
    ran: () => acts.map((act) => act.key),
    focusReturns: () => native.sent.filter((m) => m.kind === "pe.focus-return").length,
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

  // Arrow keys move the highlight; Enter runs it.
  page.key("ArrowDown");
  expect(page.selected()).toEqual(["revit:ID_WINDOW"]);
  expect(page.input.getAttribute("aria-activedescendant")).toBe(page.option("ID_WINDOW").id);
  page.key("Enter");
  await until(() => page.acts.length === 1);
  expect(page.acts[0]).toMatchObject({
    key: "revit:ID_WINDOW",
    expectedDocument: { key: target.key, fence: target.fence },
  });
  // A run that succeeded clears the line, closes the dropdown and hands the keyboard to the drawing.
  await until(() => page.input.value === "");
  expect([page.options(), page.open(), page.focusReturns()]).toEqual([[], false, 1]);

  // Escape clears the line; pe.js returns the keyboard to the drawing.
  page.type("wa");
  await until(() => page.options().length === 2);
  page.key("Escape");
  expect([page.input.value, page.options(), page.open()]).toEqual(["", [], false]);
  expect(page.focusReturns()).toBe(2);
  expect([page.acts.length, page.lookups()]).toEqual([1, 0]);
  page.window.close();
});

it("Enter during a newer pending search waits for its answer, and blur or another keystroke drops it", async () => {
  const page = quickCommand();
  page.only("wa", "ID_WALL");
  page.only("win", "ID_WINDOW");
  page.input.focus();
  page.type("wa");
  await until(() => page.titles().join() === "Wall");
  // The newer words are pending while Wall is still on screen: Enter waits, then runs the newer answer.
  const pending = page.gate("win");
  page.type("win");
  expect(page.list.getAttribute("aria-busy")).toBe("true");
  page.key("Enter");
  await settle();
  expect(page.acts).toHaveLength(0);
  pending.resolve();
  await until(() => page.acts.length === 1);
  expect(page.ran()).toEqual(["revit:ID_WINDOW"]);
  expect(page.list.hasAttribute("aria-busy")).toBe(false);
  await until(() => page.input.value === "");

  // Blur drops a held Enter.
  const held = page.gate("wi");
  page.input.focus();
  page.type("wi");
  page.key("Enter");
  page.input.blur();
  held.resolve();
  await settle();
  // Another keystroke drops it too.
  const again = page.gate("wal");
  page.input.focus();
  page.type("wal");
  page.key("Enter");
  page.key("ArrowDown");
  again.resolve();
  await until(() => page.options().length === 2);
  await settle();
  expect(page.acts).toHaveLength(1);
  page.window.close();
});

it("review-popover-4 #1: blur closes the list, and focusing again searches the current words", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wall");
  await until(() => page.options().length === 2);
  page.input.blur();
  expect([page.open(), page.options()]).toEqual([false, []]);
  // An answer still in flight at blur is dropped, and refocus asks again even with older matches gone or shown.
  const late = page.gate("win");
  page.input.focus();
  page.type("win");
  page.input.blur();
  late.resolve();
  await settle();
  expect([page.open(), page.options()]).toEqual([false, []]);
  const before = page.searches.length;
  page.input.focus();
  await until(() => page.searches.length === before + 1);
  await until(() => page.open() && page.options().length === 2);
  expect(page.input.value).toBe("win");
  // Choosing with the pointer keeps the keyboard in the box.
  const down = new page.window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
  page.option("ID_WALL").dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  page.window.close();
});

it("review-popover-4 #3: a second Enter while a run is in flight is not admitted and the first receipt still counts", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wall");
  await until(() => page.options().length === 2);
  const reply = page.holdActs();
  page.key("Enter");
  await until(() => page.acts.length === 1);
  page.key("Enter");
  await settle();
  expect([page.acts.length, page.option("ID_WALL").dataset.state]).toEqual([1, "running"]);
  reply.resolve();
  // The first run succeeded at the same words: the line clears and the keyboard goes to the drawing.
  await until(() => page.input.value === "");
  expect([page.open(), page.focusReturns()]).toEqual([false, 1]);
  page.window.close();
});

it("review-popover-4 #4: a Done row presses again, and a success for older words leaves newer typing", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  const reply = page.holdActs();
  page.key("Enter");
  await until(() => page.acts.length === 1);
  page.type("wal");
  await until(() => !page.list.hasAttribute("aria-busy"));
  reply.resolve();
  await until(() => page.status("ID_WALL") === "Done");
  expect([page.input.value, page.open(), page.focusReturns()]).toEqual(["wal", true, 0]);
  expect(page.option("ID_WALL").getAttribute("aria-disabled")).toBe("false");
  page.key("Enter");
  await until(() => page.acts.length === 2);
  expect(page.ran()).toEqual(["revit:ID_WALL", "revit:ID_WALL"]);
  page.window.close();
});

it("review-popover-4 #6: a refused row shows its current reason after a refresh", async () => {
  const page = quickCommand();
  page.rows[0].availability = { state: "unavailable", reason: "Requires a plan view" };
  page.input.focus();
  page.type("wa");
  await until(() => page.status("ID_WALL") === "Requires a plan view");
  page.rows[0].availability = { state: "unavailable", reason: "Requires a different editing mode" };
  page.type("wal");
  await until(() => !page.list.hasAttribute("aria-busy"));
  const wall = page.option("ID_WALL");
  expect(page.status("ID_WALL")).toBe("Requires a different editing mode");
  expect(page.document.getElementById(wall.getAttribute("aria-describedby")!)?.textContent).toBe(
    "Requires a different editing mode",
  );
  page.window.close();
});

it("an unavailable match is a disabled option carrying its reason, and runs by neither Enter nor click", async () => {
  const page = quickCommand();
  page.rows[0].availability = { state: "unavailable", reason: "Not in a schedule view" };
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  const wall = page.option("ID_WALL");
  expect([wall.getAttribute("role"), wall.getAttribute("aria-disabled")]).toEqual([
    "option",
    "true",
  ]);
  expect(wall.getAttribute("aria-label")).toBe("Wall");
  expect(page.option("ID_WINDOW").getAttribute("aria-disabled")).toBe("false");
  // The first available match is highlighted; a click on the unavailable one selects it but does not run it.
  expect(page.selected()).toEqual(["revit:ID_WINDOW"]);
  wall.click();
  expect(page.selected()).toEqual(["revit:ID_WALL"]);
  page.key("Enter");
  await settle();
  expect(page.acts).toHaveLength(0);
  // A click on an available match runs it through the same path as Enter.
  page.option("ID_WINDOW").click();
  await until(() => page.acts.length === 1);
  expect(page.ran()).toEqual(["revit:ID_WINDOW"]);
  page.window.close();
});

it("a click on rows the newer words have not answered does nothing", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  const newer = page.gate("win");
  page.type("win");
  page.option("ID_WALL").click();
  await settle();
  expect(page.acts).toHaveLength(0);
  newer.resolve();
  await settle();
  page.window.close();
});

it("a refreshed answer keeps the highlighted command", async () => {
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
  page.only("wind", "ID_WALL");
  page.type("wind");
  await until(() => page.options().length === 1);
  expect(page.selected()).toEqual(["revit:ID_WALL"]);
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

it("review-popover-5 #1: a caret key drops a held Enter without being blocked, and IME composition never runs a command", async () => {
  const page = quickCommand();
  const press = (init: KeyboardEventInit) => {
    const event = new page.window.KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    page.input.dispatchEvent(event);
    return event.defaultPrevented;
  };
  page.only("wa", "ID_WALL");
  page.only("win", "ID_WINDOW");
  page.input.focus();
  page.type("wa");
  await until(() => page.titles().join() === "Wall");
  // Enter waits for the newer words; moving the caret drops it, and the caret still moves.
  const caret = page.gate("win");
  page.type("win");
  page.key("Enter");
  expect(press({ key: "ArrowLeft" })).toBe(false);
  caret.resolve();
  await until(() => page.titles().join() === "Window");
  await settle();
  expect(page.acts).toHaveLength(0);
  // Enter that commits an IME composition is the IME's, not a command press.
  expect(press({ key: "Enter", isComposing: true })).toBe(false);
  expect(press({ key: "Process", keyCode: 229 })).toBe(false);
  await settle();
  expect(page.acts).toHaveLength(0);
  // Composing also drops an Enter held for newer words.
  const composing = page.gate("wind");
  page.type("wind");
  page.key("Enter");
  press({ key: "Process", keyCode: 229 });
  composing.resolve();
  await until(() => !page.list.hasAttribute("aria-busy"));
  await settle();
  expect(page.acts).toHaveLength(0);
  page.window.close();
});

it("review-popover-5 #4: a running row that becomes unavailable shows its reason at once, busy apart, and the highlight shows it in full", async () => {
  const page = quickCommand();
  const reason =
    "Requires a plan view: open a floor plan or a reflected ceiling plan to place this";
  const detail = () => page.document.getElementById("detail")?.textContent;
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  const reply = page.holdActs();
  page.key("Enter");
  await until(() => page.acts.length === 1);
  const wall = page.option("ID_WALL");
  expect([page.status("ID_WALL"), wall.getAttribute("aria-busy"), detail() ?? ""]).toEqual([
    "Running…",
    "true",
    "",
  ]);
  page.rows[0].availability = { state: "unavailable", reason };
  page.type("wal");
  await until(() => page.status("ID_WALL") === reason);
  expect(page.selected()).toEqual(["revit:ID_WALL"]);
  expect([
    wall.dataset.state,
    wall.getAttribute("aria-busy"),
    wall.getAttribute("aria-disabled"),
  ]).toEqual(["refused", "true", "true"]);
  expect(page.document.getElementById(wall.getAttribute("aria-describedby")!)?.textContent).toBe(
    reason,
  );
  // The strip clips the row's reason; the highlighted row's whole reason shows under the list and on hover.
  expect(detail()).toBe(reason);
  expect(wall.querySelector<HTMLElement>(".pe-do-status")!.title).toBe(reason);
  reply.resolve();
  await until(() => !wall.hasAttribute("aria-busy"));
  expect([page.status("ID_WALL"), page.input.value, page.focusReturns()]).toEqual([
    reason,
    "wal",
    0,
  ]);
  // Highlighting an available row clears the detail.
  page.key("ArrowDown");
  expect(detail()).toBe("");
  page.window.close();
});

it("catalog: a source still loading shows its reason under the box from the latest answer", async () => {
  const page = quickCommand();
  page.sources.pages = { state: "unknown", reason: "Checking Pages again." };
  const why = page.document.getElementById("why") as HTMLOutputElement;
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  expect([why.value, why.title]).toEqual([
    "Pages: Checking Pages again.",
    "Pages: Checking Pages again.",
  ]);
  // The next answer says the source is back: its status leaves with it.
  delete page.sources.pages;
  page.type("wal");
  await until(() => why.value === "");
  // Nothing found reads as the answer's own note.
  page.only("zz");
  page.type("zz");
  await until(() => why.value === "No command matches “zz”");
  page.window.close();
});

it("catalog: a change asks again for the same words only while the box has the keyboard, and a held Enter waits for it", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  const asked = page.searches.length;
  page.only("wa", "ID_WINDOW");
  page.catalogChanged();
  await until(() => page.titles().join() === "Window");
  expect(page.searches.length).toBe(asked + 1);

  // An Enter held for a pending answer moves to the refreshed one for the same words.
  const older = page.gate("wa");
  page.catalogChanged();
  page.key("Enter");
  const newer = page.gate("wa");
  page.only("wa", "ID_WALL");
  page.catalogChanged();
  older.resolve();
  await settle();
  expect(page.acts).toHaveLength(0);
  newer.resolve();
  await until(() => page.acts.length === 1);
  expect(page.ran()).toEqual(["revit:ID_WALL"]);
  await until(() => page.input.value === "");

  // A blurred Page's list stays closed through a background refresh.
  page.input.focus();
  page.type("wi");
  await until(() => page.options().length === 2);
  page.input.blur();
  const quiet = page.searches.length;
  page.catalogChanged();
  await settle();
  expect([page.searches.length, page.open(), page.options()]).toEqual([quiet, false, []]);
  page.window.close();
});

it("catalog: a row whose availability is unknown is not chosen first and does not run, with its reason in full", async () => {
  const page = quickCommand();
  page.rows[0].availability = { state: "unknown", reason: "Revit is busy; try again in a moment" };
  page.input.focus();
  page.type("wa");
  await until(() => page.status("ID_WALL") === "Revit is busy; try again in a moment");
  expect(page.selected()).toEqual(["revit:ID_WINDOW"]);
  const wall = page.option("ID_WALL");
  expect(wall.getAttribute("aria-disabled")).toBe("true");
  wall.click();
  expect(page.document.getElementById("detail")?.textContent).toBe(
    "Revit is busy; try again in a moment",
  );
  page.key("Enter");
  await settle();
  expect(page.acts).toHaveLength(0);
  page.window.close();
});

// review-catalog-integ-1 #1: a query is its words and the document opening. Another opening is a new query, which
// drops a held Enter as a keystroke does: the Enter never runs against an opening it was not pressed for.
it("catalog: an Enter held for one opening does not run after the Page is bound to another", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wa");
  await until(() => page.options().length === 2);
  const held = page.gate("wal");
  page.type("wal");
  page.key("Enter");
  page.switchTo("second");
  held.resolve();
  await settle();
  expect(page.acts).toHaveLength(0);
  await until(() => page.list.getAttribute("aria-busy") === null);
  // A fresh Enter on the new opening's answer runs there.
  page.key("Enter");
  await until(() => page.acts.length === 1);
  expect(
    (page.acts[0] as unknown as { expectedDocument: { fence: { openId: string } } })
      .expectedDocument.fence.openId,
  ).toBe("second");
  page.window.close();
});

// review-catalog-integ-1 #2: a catalog refresh is a new answer to the same query, so a success still closes the list
// and hands the keyboard back however many refreshes arrived while it ran.
it("catalog: a success after a same-words refresh still clears the line, closes the list and returns focus", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wa");
  await until(() => page.options().filter((el) => el.dataset.state === "ready").length === 2);
  const act = page.holdActs();
  page.key("Enter");
  await until(() => page.acts.length === 1);
  const asked = page.searches.length;
  page.catalogChanged();
  page.catalogChanged();
  await until(() => page.searches.length === asked + 2);
  await until(() => page.list.getAttribute("aria-busy") === null);
  act.resolve();
  await until(() => page.input.value === "");
  expect([page.open(), page.focusReturns()]).toEqual([false, 1]);
  page.window.close();
});

// review-catalog-integ-1 #3: a found row stands in for a read only for the answer that produced it. A capability
// change drops it: the control is not pressed on the old row, reads its own afresh, and a remount reads again.
it("catalog: a <pe-do> handed a found row reads afresh after a capability change and never presses the old row", async () => {
  const page = quickCommand();
  const { window, document } = page;
  const { pe } = window as unknown as {
    pe: { find(words: string, options: { actions: boolean }): Promise<{ capabilities: Row[] }> };
  };
  const { capabilities } = await pe.find("wall", { actions: true });
  const el = document.createElement("pe-do") as HTMLElement & { row: unknown; press(): unknown };
  el.setAttribute("key", "revit:ID_WALL");
  el.row = capabilities.find((r) => r.key === "revit:ID_WALL");
  document.body.append(el);
  await until(() => el.dataset.state === "ready");
  expect(page.lookups()).toBe(0);
  page.rows[0].availability = { state: "unknown", reason: "Still checking" };
  page.catalogChanged();
  expect(el.press()).toBeUndefined(); // the found row belongs to the answer before the change
  await until(() => el.dataset.state === "refused");
  expect(page.lookups()).toBe(1);
  el.remove();
  document.body.append(el);
  await until(() => page.lookups() === 2);
  await settle();
  expect([el.dataset.state, el.press(), page.acts.length]).toEqual(["refused", undefined, 0]);
  page.window.close();
});

// review-catalog-integ-2 #2: a run settles through its handle, so a success still closes the line after a refresh took
// its option out of the list.
it("catalog: a success whose option a refresh removed still clears the line, closes the list and returns focus", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wa");
  await until(() => page.options().filter((el) => el.dataset.state === "ready").length === 2);
  const act = page.holdActs();
  page.key("Enter");
  await until(() => page.acts.length === 1);
  page.only("wa", "ID_WINDOW");
  page.catalogChanged();
  await until(() => page.titles().join() === "Window");
  act.resolve();
  await until(() => page.input.value === "");
  expect([page.open(), page.focusReturns()]).toEqual([false, 1]);
  page.window.close();
});

// review-catalog-integ-2 #1: each run settles only the query it was pressed for. A success in the old opening leaves
// the same command, pressed again in the new opening, to its own run.
it("catalog: a success for the old opening does not close the line for the same command run in the new one", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wa");
  await until(() => page.options().filter((el) => el.dataset.state === "ready").length === 2);
  const runs = page.holdEachAct();
  page.key("Enter");
  await until(() => runs.length === 1);
  page.switchTo("second");
  await until(
    () =>
      page.list.getAttribute("aria-busy") === null &&
      page.option("ID_WALL")?.dataset.state === "ready",
  );
  page.key("Enter");
  await until(() => runs.length === 2);
  expect(
    page.acts.map(
      (act) =>
        (act as unknown as { expectedDocument: { fence: { openId: string } } }).expectedDocument
          .fence.openId,
    ),
  ).toEqual(["open", "second"]);
  runs[0].resolve();
  await settle();
  expect([page.input.value, page.open(), page.focusReturns()]).toEqual(["wa", true, 0]);
  runs[1].resolve();
  await until(() => page.input.value === "");
  expect([page.open(), page.focusReturns()]).toEqual([false, 1]);
  page.window.close();
});

// review-catalog-integ-2 #3: the query is its normalized words and opening, compared by value. A trailing space
// leaves it the same query, so the success still closes it.
it("catalog: a trailing space typed while a command runs leaves the same query, which its success closes", async () => {
  const page = quickCommand();
  page.input.focus();
  page.type("wa");
  await until(() => page.options().filter((el) => el.dataset.state === "ready").length === 2);
  const act = page.holdActs();
  page.key("Enter");
  await until(() => page.acts.length === 1);
  page.key(" ");
  page.type("wa ");
  await settle();
  act.resolve();
  await until(() => page.input.value === "");
  expect([page.open(), page.focusReturns()]).toEqual([false, 1]);
  page.window.close();
});
