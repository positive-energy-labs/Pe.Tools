import { readFileSync } from "node:fs";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vite-plus/test";
import { createCapabilityCatalogSource } from "@pe/mcps";
import { memoryLanding } from "@pe/runtime";
import { machineFixture } from "../../../packages/host-contracts/tests/agent/machine-fixture.ts";
import { fixtureDocumentKey } from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { projectRevitCommandRows } from "../src/revit-command-rows.ts";
import { createPeRoutes } from "../src/pe-routes.ts";
import { pageLibrary } from "../src/pages-route.ts";

type Answer = (url: URL, init: RequestInit) => Response | undefined | Promise<Response | undefined>;
const row = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  kind: key.split(":")[0],
  icon: { image: "/pe/pod-icons/witness/icon.png" },
  title: `Title of ${key}`,
  description: `About ${key}`,
  needs: "nothing",
  ...extra,
});

type Opening = { key: string; fence: Record<string, unknown> };
/** The host's answer to the Page's opening read: the exact opening of its load's document, in resolved headers. */
const openingReply = (opening: Opening) =>
  Response.json(
    {},
    {
      headers: {
        "x-pe-resolved-document-key": encodeURIComponent(opening.key),
        "x-pe-resolved-fence": encodeURIComponent(JSON.stringify(opening.fence)),
      },
    },
  );

/** A find answer as the host's find door sends it: the rows, and the opening they were read for. */
const foundFor = (opening: Opening, body: unknown) =>
  Response.json(body, { headers: openingReply(opening).headers });

/**
 * The served pe.js in a real DOM at /pages/todo/ (on `document` when given: its address's target), with the host's
 * answers and every request recorded. `catalog()` sends `catalog` on the Page's own event stream.
 */
// The quick command's matches are a popover; JSDOM has none, so model togglePopover(force).
const quickCommandPopover = (window: { HTMLElement: { prototype: object } }) =>
  Reflect.set(window.HTMLElement.prototype, "togglePopover", function (force?: boolean) {
    return !!force;
  });
function page(
  answer: Answer,
  {
    framed = false,
    html = "",
    document,
    setup = (_window: Window) => {},
  }: { framed?: boolean; html?: string; document?: string; setup?: (window: Window) => void } = {},
) {
  const address = `http://127.0.0.1:5180/pages/todo/${document ? `?target=${encodeURIComponent(document)}` : ""}`;
  const openTicket = { hostStart: crypto.randomUUID(), ticket: 1 };
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, {
    url: address,
    runScripts: "outside-only",
  });
  const { window } = dom;
  const sent: { url: string; body: unknown }[] = [];
  const native: unknown[] = [];
  const opened: string[] = [];
  const parent: { message: unknown; origin: string }[] = [];
  window.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(
      input instanceof Request ? input.url : input,
      "http://127.0.0.1:5180/pages/todo/",
    );
    sent.push({
      url: url.pathname + url.search,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (url.pathname === "/pages/todo/state" && url.searchParams.get("opening") === "1")
      return Response.json(openTicket);
    return (await answer(url, init)) ?? new Response(null, { status: 404 });
  };
  const streams: { url: string; listeners: Map<string, () => void> }[] = [];
  Object.assign(window, {
    Response,
    Headers,
    Request,
    MessageChannel,
    EventSource: class {
      listeners = new Map<string, () => void>();
      constructor(readonly url: string) {
        expect(new URL(url).pathname).toBe("/pages/todo/events");
        streams.push(this);
      }
      addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, listener);
      }
      close() {}
    },
  });
  Object.defineProperty(window, "crypto", { value: globalThis.crypto });
  // `top` and `parent` are unforgeable in a window, so a framed Page sees them through its own `window`.
  const frame = {
    postMessage: (message: unknown, origin: string, [opening]: MessagePort[] = []) => {
      if (!opening) {
        parent.push({ message, origin });
        return;
      }
      expect(message).toEqual({ pe: "page", kind: "begin-open" });
      opening.on("message", (reply) => {
        if (reply) parent.push({ message: reply, origin });
        opening.close();
      });
      opening.postMessage("ready");
    },
    get location(): never {
      throw Error("A sandboxed Page cannot navigate its parent");
    },
  };
  const own: Window = new Proxy(window, {
    get: (target, name) =>
      name === "top" || name === "parent" ? (framed ? frame : own) : Reflect.get(target, name),
  });
  Object.assign(window, {
    chrome: { webview: { postMessage: (message: unknown) => native.push(message) } },
    __frame: own,
    open: (href: string) => opened.push(href),
  });
  setup(window as unknown as Window);
  window.eval(`((window) => {${pageLibrary("/pages/pe.js")!}})(window.__frame)`);
  const catalog = () => {
    for (const stream of streams) stream.listeners.get("catalog")?.();
  };
  const fromParent = (data: unknown, origin = window.location.origin) => {
    const event = new window.MessageEvent("message", { data, origin });
    Object.defineProperty(event, "source", { value: frame });
    window.dispatchEvent(event);
  };
  return { window, document: window.document, sent, native, parent, opened, catalog, fromParent };
}
const settle = () => new Promise((ok) => setTimeout(ok, 0));
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((ok) => setTimeout(ok, 5));
  expect(check()).toBe(true);
};
describe("<pe-do>", () => {
  it("runs a pane intent through the mounted button with its existing request and receipt identity", async () => {
    const key = "script:@witness/src/Witness.cs";
    const load = crypto.randomUUID();
    const id = crypto.randomUUID();
    const sourceRevision = "a".repeat(64);
    const settled = Promise.withResolvers<void>();
    const target = {
      key: "C:/model.rvt",
      fence: { incarnationId: "s1", openId: "open", keyEpoch: 0 },
    };
    const { window, document, fromParent, sent, parent } = page(
      async (url) => {
        if (url.pathname.endsWith("/find"))
          return foundFor(target, {
            capabilities: [row(key, { needs: "document", package: { sha256: sourceRevision } })],
          });
        if (url.pathname.endsWith("/act")) {
          await settled.promise;
          return Response.json({
            kind: "executed",
            result: {
              kind: "receipt",
              receipt: { id, state: "succeeded", result: { status: "Succeeded" } },
            },
          });
        }
      },
      {
        document: target.key,
        framed: true,
        html: `<meta name="pe-native-view" data-surface="revit-pane" data-load="${load}"><pe-do key="${key}" mode="full"></pe-do>`,
        setup: (window) =>
          Reflect.set(
            Object.getPrototypeOf(window.document.createElement("button")),
            "checkVisibility",
            () => true,
          ),
      },
    );
    try {
      const button = document.querySelector<HTMLElement>("pe-do")!;
      await until(() => button.dataset.state === "ready");
      const disclosed = () => {
        fromParent({ kind: "pe.pane-probe" });
        const { presentation } = parent.at(-1)?.message as {
          presentation: { controls: { id: string }[] };
        };
        return presentation.controls[0]!;
      };
      const control = disclosed();
      expect(control).toMatchObject({
        key,
        document: target,
        input: {},
        mode: "full",
        sourceRevision,
      });
      const press = { kind: "pe.pane-press", intent: { id, load, control } };
      fromParent(press, "http://127.0.0.1:1");
      fromParent({ ...press, intent: { ...press.intent, load: crypto.randomUUID() } });
      button.setAttribute("input", '{"input":{"witness":"new"}}');
      fromParent(press);
      expect(sent.filter(({ url }) => url.includes("/act"))).toHaveLength(0);
      const current = disclosed();
      expect(current.id).not.toBe(control.id);
      const currentPress = { ...press, intent: { ...press.intent, control: current } };
      fromParent(currentPress);
      fromParent(currentPress);
      expect(disclosed()).toEqual(current);
      const confirmation = crypto.randomUUID();
      const challenge = { ...currentPress, intent: { ...currentPress.intent, confirmation } };
      button.hidden = true;
      const presented = parent.length;
      fromParent(challenge);
      expect(parent).toHaveLength(presented);
      button.hidden = false;
      fromParent({ ...challenge, intent: { ...challenge.intent, id: crypto.randomUUID() } });
      expect(parent).toHaveLength(presented);
      fromParent(challenge);
      expect(parent.at(-1)?.message).toMatchObject({
        presentation: { confirmation, controls: [current] },
      });
      button.remove();
      fromParent(challenge);
      expect(parent).toHaveLength(presented + 1);
      document.body.append(button);
      settled.resolve();
      await until(() => button.dataset.receipt === id);
      fromParent(currentPress);
      expect(sent.filter(({ url }) => url.includes("/act"))).toEqual([
        {
          url: `/pages/todo/act?paneIntent=${id}`,
          body: {
            key,
            mode: "full",
            id,
            expectedDocument: target,
            input: { input: { witness: "new" } },
          },
        },
      ]);
    } finally {
      window.close();
    }
  });
  // Review 65b5d841 #1: a held press keeps what was clicked; a different act on the re-read runs nothing.
  it.each(["key", "opening"])(
    "a held press does not run when its %s changed before the re-read",
    async (change) => {
      const key = "script:@witness/src/Witness.cs";
      const other = "script:@witness/src/Other.cs";
      let fence = { incarnationId: "s1", openId: "open", keyEpoch: 0 };
      let reread: PromiseWithResolvers<void> | undefined;
      const { document, sent, catalog } = page(
        async (url) => {
          if (url.pathname === "/pages/todo/find") {
            await reread?.promise;
            const reply = openingReply({ key: "C:/model.rvt", fence });
            return Response.json(
              {
                capabilities: [row(key, { needs: "document" }), row(other, { needs: "document" })],
              },
              { headers: reply.headers },
            );
          }
          if (url.pathname === "/pages/todo/act")
            return Response.json({
              kind: "executed",
              result: { kind: "receipt", receipt: { id: "r1", state: "running" } },
            });
        },
        { document: "C:/model.rvt" },
      );
      document.body.innerHTML = `<pe-do key="${key}"></pe-do>`;
      const element = document.querySelector<HTMLElement>("pe-do")!;
      await until(() => element.dataset.state === "ready");
      reread = Promise.withResolvers<void>();
      catalog();
      await settle();
      element.querySelector("button")!.click();
      expect(element.dataset.state).toBe("running");
      if (change === "key") element.setAttribute("key", other);
      else fence = { ...fence, openId: "reopened" };
      reread.resolve();
      await until(() => element.dataset.state !== "running");
      await settle();
      expect(sent.filter(({ url }) => url === "/pages/todo/act")).toHaveLength(0);
    },
  );
  // 2026-12-01 field run: a press between a catalog change and its re-read did nothing, and every
  // change read the Page's opening from Revit (`revit.context.summary`) once per button.
  it("holds a press made while its row re-reads and runs it once on the new answer, reading no opening from Revit", async () => {
    const key = "script:@witness/src/Witness.cs";
    const target = {
      key: "C:/model.rvt",
      fence: { incarnationId: "s1", openId: "open", keyEpoch: 0 },
    };
    let reread: PromiseWithResolvers<void> | undefined;
    const { document, sent, catalog } = page(
      async (url) => {
        if (url.pathname === "/pages/todo/find") {
          await reread?.promise;
          const reply = openingReply(target);
          return Response.json(
            { capabilities: [row(key, { needs: "document" })] },
            { headers: reply.headers },
          );
        }
        if (url.pathname === "/pages/todo/act")
          return Response.json({
            kind: "executed",
            result: { kind: "receipt", receipt: { id: "r1", state: "running" } },
          });
        if (url.pathname === "/pages/todo/actions")
          return Response.json([{ id: "r1", state: "succeeded", result: { status: "Succeeded" } }]);
      },
      { document: target.key },
    );
    document.body.innerHTML = `<pe-do key="${key}"></pe-do>`;
    const element = document.querySelector<HTMLElement>("pe-do")!;
    const button = element.querySelector("button")!;
    const input = { level: "clicked" };
    (element as HTMLElement & { input: unknown }).input = input;
    await until(() => element.dataset.state === "ready");
    reread = Promise.withResolvers<void>();
    catalog();
    await settle();
    const settled = new Promise<CustomEvent>((ok) =>
      element.addEventListener("pe-do", (event) => ok(event as CustomEvent)),
    );
    button.click();
    input.level = "edited after the click"; // review 706593a1 #2: the held press keeps what was clicked
    expect(element.dataset.state).toBe("running");
    expect(sent.filter(({ url }) => url === "/pages/todo/act")).toHaveLength(0);
    reread.resolve();
    const { detail } = await settled;
    expect(detail.error ?? null).toBeNull();
    expect(detail).toMatchObject({ key, state: "succeeded" });
    expect(sent.filter(({ url }) => url === "/pages/todo/act")).toHaveLength(1);
    expect(sent.find(({ url }) => url === "/pages/todo/act")!.body).toMatchObject({
      expectedDocument: target,
      input: { level: "clicked" },
    });
    expect(sent.filter(({ url }) => url === "/pages/todo/call")).toHaveLength(0);
  });
  // Review 706593a1 #3: a find that names no opening leaves its rows unnamed; asking Revit afterwards could stamp
  // the older answer with a later opening.
  it("refuses a row whose find named no opening instead of borrowing one from Revit", async () => {
    const key = "script:@witness/src/Witness.cs";
    const { document, sent } = page(
      async (url) => {
        if (url.pathname === "/pages/todo/find")
          return Response.json({ capabilities: [row(key, { needs: "document" })] });
        if (url.pathname === "/pages/todo/act")
          return Response.json({
            kind: "executed",
            result: { kind: "receipt", receipt: { id: "r1", state: "running" } },
          });
      },
      { document: "C:/model.rvt" },
    );
    document.body.innerHTML = `<pe-do key="${key}"></pe-do>`;
    const element = document.querySelector<HTMLElement>("pe-do")!;
    await until(() => element.dataset.state === "ready");
    element.querySelector("button")!.click();
    await until(() => element.dataset.state === "refused");
    expect(sent.filter(({ url }) => url === "/pages/todo/call")).toHaveLength(0);
    expect(sent.filter(({ url }) => url === "/pages/todo/act")).toHaveLength(0);
  });
  it("draws the catalog's Lucide glyph and falls back when the key is unknown", async () => {
    const { document } = page((url) =>
      url.pathname === "/pages/todo/find"
        ? Response.json({
            capabilities: [
              row("op:known", { icon: { glyph: "Wrench" } }),
              row("op:unknown", { icon: { glyph: "<svg onload='alert(1)'>" } }),
            ],
          })
        : undefined,
    );
    document.body.innerHTML = '<pe-do key="op:known"></pe-do><pe-do key="op:unknown"></pe-do>';
    await until(() => document.querySelectorAll('pe-do[data-state="ready"]').length === 2);
    expect(document.querySelector('pe-do[key="op:known"] svg.lucide-wrench path')).not.toBeNull();
    expect(document.querySelector('pe-do[key="op:unknown"] svg.lucide-zap path')).not.toBeNull();
    expect(document.querySelector("[onload]")).toBeNull();
  });
  it.each(["row refresh", "replacement"])("holds one write across %s", async (change) => {
    const key = "script:@witness/src/Witness.cs";
    const running = Promise.withResolvers<void>();
    const target = {
      kind: "document",
      key: "C:/model.rvt",
      session: "s1",
      fence: { incarnationId: "s1", openId: "open", keyEpoch: 0 },
    };
    let title = `Title of ${key}`;
    const { document, sent, native, catalog } = page(
      async (url) => {
        if (url.pathname === "/pages/todo/find")
          return foundFor(target, {
            capabilities: [row(`${key}x`), row(key, { title, needs: "document" })],
          });
        if (url.pathname === "/pages/todo/act")
          return Response.json({
            kind: "executed",
            result: { kind: "receipt", receipt: { id: "r1", state: "running" } },
          });
        if (url.pathname === "/pages/todo/actions") {
          await running.promise;
          return Response.json([
            { id: "r1", state: "succeeded", result: { status: "Succeeded", data: "witness" } },
          ]);
        }
      },
      { document: target.key },
    );
    const html = `<pe-do key="${key}" mode="full"></pe-do>`;
    document.body.innerHTML = html;
    const element = document.querySelector<HTMLElement>("pe-do")!;
    const button = element.querySelector("button")!;
    await until(() => !button.disabled);
    const find = sent.find(({ url }) => url.startsWith("/pages/todo/find?"))!;
    expect(new URL(find.url, "http://h").searchParams.get("key")).toBe(key);
    expect(button.textContent).toBe(`Title of ${key}`);
    expect(button.title).toBe(`About ${key}`);
    expect(element.querySelector("img")!.getAttribute("src")).toBe(
      "/pe/pod-icons/witness/icon.png",
    );
    const settled = new Promise<CustomEvent>((ok) =>
      element.addEventListener("pe-do", (event) => ok(event as CustomEvent)),
    );
    const peer = change === "replacement" ? document.createElement("pe-do") : null;
    if (peer) {
      peer.setAttribute("key", key);
      element.after(peer);
      await until(() => peer.dataset.state === "ready");
    }
    button.click();
    await until(() => sent.some(({ url }) => url === "/pages/todo/act"));
    catalog();
    await settle();
    button.click();
    if (peer) {
      Reflect.set(document, "hasFocus", () => true);
      expect.soft(peer.dataset.state).toBe("running");
      document.body.innerHTML = html;
      const replacement = document.querySelector<HTMLElement>("pe-do")!;
      const next = replacement.querySelector("button")!;
      try {
        await until(() => next.textContent === title);
        expect.soft(next.disabled).toBe(true);
        expect.soft(replacement.getAttribute("aria-busy")).toBe("true");
        next.click();
        await settle();
      } finally {
        running.resolve();
      }
      const { detail } = await settled;
      expect.soft(sent.filter(({ url }) => url === "/pages/todo/act")).toHaveLength(1);
      expect(detail).toMatchObject({ key, state: "succeeded", receipt: { id: "r1" } });
      expect(replacement.dataset.state).toBe("ready");
      expect(replacement.dataset.receipt).toBeUndefined();
      expect(next.disabled).toBe(false);
      expect(native).toEqual([]);
      return;
    }
    title = "Write (refreshed)";
    catalog();
    await until(() => button.textContent === title);
    expect.soft(element.getAttribute("aria-busy")).toBe("true");
    button.click();
    running.resolve();
    const { detail } = await settled;
    expect(sent.filter(({ url }) => url === "/pages/todo/act")).toHaveLength(1);
    expect(sent.find(({ url }) => url === "/pages/todo/act")!.body).toMatchObject({
      key,
      mode: "full",
      expectedDocument: { key: target.key, fence: target.fence },
    });
    expect(detail).toMatchObject({ key, state: "succeeded", receipt: { id: "r1" } });
    expect(element.dataset.receipt).toBe("r1");
    expect(element.querySelector('[role="status"]')!.textContent).toBe("Done");
    expect(element.hasAttribute("aria-busy")).toBe(false);
  });

  // review-catalog-integ-3 #1: focus on a form whose named control shadows `closest` must not lose the outcome.
  it("a run settles its handle and event when focus sits on a form with shadowing fields", async () => {
    const key = "script:@witness/src/Witness.cs";
    const running = Promise.withResolvers<void>();
    const { window, document } = page(async (url) => {
      if (url.pathname === "/pages/todo/find") return Response.json({ capabilities: [row(key)] });
      if (url.pathname === "/pages/todo/act")
        return Response.json({
          kind: "executed",
          result: { kind: "receipt", receipt: { id: "r1", state: "running" } },
        });
      if (url.pathname === "/pages/todo/actions") {
        await running.promise;
        return Response.json([{ id: "r1", state: "succeeded", result: { status: "Succeeded" } }]);
      }
    });
    document.body.innerHTML = `<pe-do key="${key}"></pe-do><form tabindex="0"><input name="closest"></form>`;
    const element = document.querySelector<
      HTMLElement & { press(): { settled: Promise<unknown> } }
    >("pe-do")!;
    await until(() => element.dataset.state === "ready");
    const form = document.querySelector("form")!;
    // A browser exposes named controls as form properties; model it in case JSDOM does not.
    Object.defineProperty(form, "closest", { value: form.querySelector("input") });
    const event = new Promise<CustomEvent>((ok) =>
      element.addEventListener("pe-do", (e) => ok(e as CustomEvent)),
    );
    const run = element.press();
    expect(run).toBeDefined();
    form.focus();
    running.resolve();
    await expect(run.settled).resolves.toMatchObject({ key, state: "succeeded" });
    expect((await event).detail).toMatchObject({ key, state: "succeeded" });
  });
  // review-catalog-integ-4 #1: a non-editable form's field named isContentEditable must not keep the keyboard.
  it("a non-editable form's shadowing field does not keep the keyboard after a run", async () => {
    const key = "script:@witness/src/Witness.cs";
    const { window, document, native } = page(async (url) => {
      if (url.pathname === "/pages/todo/find") return Response.json({ capabilities: [row(key)] });
      if (url.pathname === "/pages/todo/act")
        return Response.json({
          kind: "executed",
          result: { kind: "receipt", receipt: { id: "r1", state: "running" } },
        });
      if (url.pathname === "/pages/todo/actions")
        return Response.json([{ id: "r1", state: "succeeded", result: { status: "Succeeded" } }]);
    });
    document.body.innerHTML = `<pe-do key="${key}"></pe-do><form tabindex="0" contenteditable="false"><input name="isContentEditable"></form>`;
    const element = document.querySelector<
      HTMLElement & { press(): { settled: Promise<unknown> } }
    >("pe-do")!;
    await until(() => element.dataset.state === "ready");
    const form = document.querySelector("form")!;
    Object.defineProperty(form, "isContentEditable", { value: form.querySelector("input") });
    Reflect.set(document, "hasFocus", () => true);
    const run = element.press();
    form.focus();
    await expect(run.settled).resolves.toMatchObject({ key, state: "succeeded" });
    expect(native).toEqual([{ kind: "pe.focus-return" }]);
  });
  // review-catalog-integ-5 #1: the HTMLElement getter throws on SVG; a non-HTML element is never editable.
  // review-catalog-integ-6 #1: and a non-editable match does not decide; a keep-focus ancestor still keeps focus.
  // review-catalog-integ-7 #1: a label around a non-editable button returns the keyboard (no loop). #2 (a form
  // field named parentElement) is proved in Chromium only: JSDOM's own closest() walks the wrapper's
  // parentElement, so shadowing it loops inside JSDOM itself.
  const back = [{ kind: "pe.focus-return" }];
  it.each([
    [
      "an SVG on its own returns the keyboard",
      `<div><svg id="t" tabindex="0" contenteditable="false"></svg></div>`,
      back,
    ],
    [
      "an SVG inside a keep-focus region keeps it",
      `<div data-pe-keep-focus><svg id="t" tabindex="0" contenteditable="false"></svg></div>`,
      [],
    ],
    // review-catalog-integ-8 #1: inside an editor, a non-HTML node asks its nearest HTML ancestor.
    [
      "a shape in nested SVG inside an editor keeps it",
      `<div contenteditable="true"><svg><svg><rect id="t" tabindex="0"></rect></svg></svg></div>`,
      [],
    ],
    [
      "HTML in an SVG foreignObject inside an editor keeps it",
      `<div contenteditable="true"><svg><foreignObject><p id="t" tabindex="0">t</p></foreignObject></svg></div>`,
      [],
    ],
    [
      "a non-editable button inside its label returns it",
      `<label>Go <button id="t" contenteditable="false">go</button></label>`,
      back,
    ],
  ])("%s after a run", async (_name, html, expected) => {
    const key = "script:@witness/src/Witness.cs";
    const { window, document, native } = page(
      async (url) => {
        if (url.pathname === "/pages/todo/find") return Response.json({ capabilities: [row(key)] });
        if (url.pathname === "/pages/todo/act")
          return Response.json({
            kind: "executed",
            result: { kind: "receipt", receipt: { id: "r1", state: "running" } },
          });
        if (url.pathname === "/pages/todo/actions")
          return Response.json([{ id: "r1", state: "succeeded", result: { status: "Succeeded" } }]);
      },
      {
        // Like Chromium, before the runtime loads: the HTMLElement getter refuses a non-HTML receiver.
        setup: (w) => {
          const proto = (w as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement;
          const getter = Object.getOwnPropertyDescriptor(proto.prototype, "isContentEditable");
          Object.defineProperty(proto.prototype, "isContentEditable", {
            configurable: true,
            get() {
              if (!(this instanceof proto)) throw new TypeError("Illegal invocation");
              if (getter?.get) return getter.get.call(this);
              // JSDOM has no isContentEditable: the nearest contenteditable decides, as in Chromium.
              const holder = (this as Element).closest("[contenteditable]");
              return !!holder && holder.getAttribute("contenteditable") !== "false";
            },
          });
          // Like Chromium (JSDOM's own does not name a button): a label names its first labelable descendant.
          const label = (w as unknown as { HTMLLabelElement: typeof HTMLLabelElement })
            .HTMLLabelElement;
          Object.defineProperty(label.prototype, "control", {
            configurable: true,
            get() {
              return (this as HTMLLabelElement).querySelector("button,input,select,textarea");
            },
          });
        },
      },
    );
    document.body.innerHTML = `<pe-do key="${key}"></pe-do>${html}`;
    const element = document.querySelector<
      HTMLElement & { press(): { settled: Promise<unknown> } }
    >("pe-do")!;
    await until(() => element.dataset.state === "ready");
    const target = document.getElementById("t")!;
    Reflect.set(document, "hasFocus", () => true);
    const run = element.press();
    target.focus();
    await expect(run.settled).resolves.toMatchObject({ key, state: "succeeded" });
    expect(native).toEqual(expected);
  });
  it("shows the host's refusal and an unknown key in words, without a second send", async () => {
    const { document, sent } = page((url) => {
      if (url.pathname === "/pages/todo/find")
        return Response.json({
          capabilities: url.searchParams.get("key") === "op:a.b" ? [row("op:a.b")] : [],
        });
      if (url.pathname === "/pages/todo/call")
        return Response.json({ notDispatched: true }, { status: 409 });
      if (url.pathname === "/pages/todo/act")
        return Response.json({
          kind: "refused",
          refused: true,
          reason: "No Revit session is open",
          code: "session.none",
        });
    });
    document.body.innerHTML = `<pe-do key="op:a.b"></pe-do><pe-do key="op:missing"></pe-do>`;
    const [known, missing] = [...document.querySelectorAll("pe-do")] as HTMLElement[];
    await until(() => missing!.dataset.state === "refused" && known!.dataset.state === "ready");
    expect(missing!.textContent).toContain("Nothing in the catalog is named op:missing");
    expect(missing!.querySelector("button")!.disabled).toBe(true);
    known!.querySelector("button")!.click();
    await until(() => known!.dataset.state === "refused");
    expect(known!.querySelector('[role="status"]')!.textContent).toBe(
      "refused: No Revit session is open",
    );
    expect(sent.filter(({ url }) => url === "/pages/todo/act")).toHaveLength(1);
  });

  it("a standalone declarative Revit button follows a reopen of its Page's document", async () => {
    const key = "revit:ID_LINE";
    const opening = (session: string) => ({
      key: "C:/fixture.rvt",
      fence: { incarnationId: session, openId: `open-${session}`, keyEpoch: 0 },
    });
    const [first, second] = [opening("s1"), opening("s2")];
    let current = second;
    const { document, sent, catalog } = page(
      (url) => {
        if (url.pathname === "/pages/todo/find")
          return foundFor(current, {
            capabilities: [
              row(key, { title: `Line in ${current.fence.incarnationId}`, needs: "document" }),
            ],
          });
        if (url.pathname === "/pages/todo/act")
          return Response.json({ kind: "posted", commandId: "ID_LINE" });
      },
      { document: "C:/fixture.rvt" },
    );
    document.body.innerHTML = `<pe-do key="${key}"></pe-do>`;
    const button = document.querySelector<HTMLButtonElement>("pe-do button")!;
    await until(() => button.textContent === "Line in s2" && !button.disabled);
    current = first;
    catalog();
    await until(() => button.textContent === "Line in s1" && !button.disabled);
    button.click();
    await until(() => document.querySelector("pe-do")?.getAttribute("data-state") === "succeeded");
    expect(sent.find(({ url }) => url === "/pages/todo/act")?.body).toMatchObject({
      key,
      expectedDocument: { key: first.key, fence: first.fence },
    });
  });

  it.each([
    { kind: "refused", reason: "Old refusal" },
    { kind: "opened", href: "/tool?place=1" },
  ])("a delayed $kind outcome cannot navigate or repaint after its key changes", async (result) => {
    const pending = Promise.withResolvers<void>();
    const { window, document, sent, opened } = page((url) => {
      if (url.pathname === "/pages/todo/find")
        return Response.json({
          capabilities: [
            row("route:old.open", { kind: "tool" }),
            row("route:new.open", {
              kind: "tool",
              availability: { state: "unavailable", reason: "New row disabled" },
            }),
          ],
        });
      if (url.pathname === "/pages/todo/act")
        return pending.promise.then(() => Response.json(result));
    });
    Reflect.set(window, "__PE_SURFACE__", "revit-strip");
    document.body.innerHTML = '<pe-do key="route:old.open"></pe-do>';
    const element = document.querySelector<HTMLElement>("pe-do")!;
    const button = element.querySelector("button")!;
    await until(() => !button.disabled);
    const event = new Promise<unknown>((resolve) =>
      element.addEventListener("pe-do", (event) => resolve(Reflect.get(event, "detail")), {
        once: true,
      }),
    );
    button.click();
    await until(() => sent.some(({ url }) => url === "/pages/todo/act"));
    element.setAttribute("key", "route:new.open");
    await until(() => element.dataset.state === "refused");
    pending.resolve();
    expect(await event).toMatchObject({
      key: "route:old.open",
      ...(result.kind === "opened"
        ? { state: "succeeded" }
        : { state: "refused", error: result.reason }),
    });
    expect(button.disabled).toBe(true);
    expect(element.dataset.receipt).toBeUndefined();
    expect(element.querySelector('[role="status"]')?.textContent).toBe("New row disabled");
    expect.soft(opened).toEqual([]);
  });

  it("ranked and exact Page catalog reads keep the same icon and availability", async () => {
    const shared = row("op:report", {
      icon: { glyph: "Zap" },
      availability: { state: "unavailable", reason: "No report" },
    });
    const { window, document, sent } = page((url) =>
      url.pathname === "/pages/todo/find" ? Response.json({ capabilities: [shared] }) : undefined,
    );
    expect(await window.eval('pe.find("report")')).toMatchObject({ capabilities: [shared] });
    document.body.innerHTML = '<pe-do key="op:report"></pe-do>';
    await until(() => document.querySelector("pe-do")?.getAttribute("data-state") === "refused");
    expect(document.querySelector("pe-do svg.lucide-zap")).not.toBeNull();
    expect(document.querySelector('[role="status"]')?.textContent).toBe("No report");
    const queries = sent
      .filter(({ url }) => url.startsWith("/pages/todo/find?"))
      .map(({ url }) => Object.fromEntries(new URL(url, "http://h").searchParams));
    expect(queries).toEqual([{ query: "report" }, { key: "op:report", actions: "true" }]);
  });
});

it("a framed Page asks its owner to open the Host-admitted destination", async () => {
  const key = "route:settings.open";
  const place = { id: "place-id" };
  const revision = { incarnation: 1, epoch: 0, rev: 1 };
  const outcome = { kind: "opened", place, href: "/settings?place=place-id", revision };
  const { document, window, parent } = page(
    (url) => {
      if (url.pathname.endsWith("/find"))
        return Response.json({ capabilities: [row(key, { kind: "tool" })] });
      if (url.pathname.endsWith("/act")) return Response.json(outcome);
    },
    { framed: true },
  );
  document.body.innerHTML = `<pe-do key="${key}"></pe-do>`;
  const button = document.querySelector("button")!;
  await until(() => !button.disabled);
  button.click();
  await until(() => parent.length === 1);
  expect(parent).toEqual([
    {
      message: { kind: "show-place", place: place.id, revision },
      origin: window.location.origin,
    },
  ]);
  await until(() => document.querySelector("pe-do")?.getAttribute("data-state") === "succeeded");
});

describe("Page focus return", () => {
  it("a strip returns focus directly to Revit on Escape", () => {
    const { window, document, native } = page(() => undefined);
    document.body.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(native).toEqual([{ kind: "pe.focus-return" }]);
  });

  it.each([false, true])(
    "a framed Page tells its same-origin parent (admitted: %s)",
    (admitted) => {
      const { window, document, native, parent } = page(() => undefined, {
        framed: true,
        html: admitted
          ? '<meta name="pe-native-view" data-surface="revit-pane" content="signed">'
          : "",
      });
      document.body.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      expect(native).toEqual([]);
      expect(parent).toEqual([
        {
          message: { kind: "pe.focus-return" },
          origin: "http://127.0.0.1:5180",
        },
      ]);
    },
  );
});

it("refreshes the existing quick-command rows in place and reports an unknown source", async () => {
  const html = readFileSync(
    new URL(
      "../../../../examples/pods/starter-toolbar/pages/quick-command/index.html",
      import.meta.url,
    ),
    "utf8",
  );
  const first = "script:@fixture/src/First.cs";
  const second = "op:second";
  let rows = [row(first), row(second)];
  let sources = {
    "Revit commands": { state: "ready" },
  } as Record<string, { state: string; reason?: string }>;
  const { document, window, catalog } = page(
    (url) => {
      if (url.pathname !== "/pages/todo/find") return;
      const key = url.searchParams.get("key");
      return Response.json({
        capabilities: key ? rows.filter((row) => row.key === key) : rows,
        sources,
      });
    },
    { html },
  );
  quickCommandPopover(window);
  // A catalog change asks again only while the box has the keyboard; JSDOM reports no document focus.
  Reflect.set(document, "hasFocus", () => true);
  window.eval(document.querySelector("script:not([src])")!.textContent!);
  try {
    const input = document.querySelector<HTMLInputElement>("#cmd")!;
    input.value = "command";
    input.focus();
    input.dispatchEvent(new window.Event("input"));
    await until(() => document.querySelectorAll("pe-do[data-state=ready]").length === 2);
    const action = document.querySelector(`pe-do[key="${second}"]`)!;
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown" }));
    const selected = input.getAttribute("aria-activedescendant");
    rows = [row(second, { availability: { state: "unknown" } })];
    sources = {
      "Revit commands": { state: "unknown", reason: "Ribbon read offline" },
      pages: { state: "unknown", reason: "Page folders could not be read" },
    };
    catalog();
    await until(
      () =>
        document.querySelector("pe-do") === action &&
        document.querySelectorAll("pe-do").length === 1,
    );
    expect(action.getAttribute("aria-disabled")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(selected);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("command");
    const note = document.querySelector("output")?.textContent;
    expect(note).toMatch(/^Pages: Page folders could not be read/);
    expect(note).toContain("Ribbon read offline");
  } finally {
    window.close();
  }
});

it("cached Revit matches and their buttons render within the final keystroke budget while one ops read is pending", async () => {
  vi.useFakeTimers();
  const body = readFileSync(
    new URL(
      "../../../../examples/pods/starter-toolbar/pages/quick-command/index.html",
      import.meta.url,
    ),
    "utf8",
  );
  const key = fixtureDocumentKey("fixture/wall");
  const target = {
    key,
    session: "fixture",
    fence: { incarnationId: "i", openId: "a", keyEpoch: 0 },
  };
  const read = vi.fn(async () => ({
    rows: [{ id: "ID_WALL", title: "Wall", canPost: true }],
    page: { totalCount: 1, returnedCount: 1, isTruncated: false },
  }));
  const ops = vi.fn(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
    return Response.json({ operations: [] });
  });
  const transport = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/ops") return ops();
    return Response.json({ result: { recents: [] } });
  });
  vi.stubGlobal("fetch", transport);
  const machine = vi.fn(() => machineFixture());
  const source = createCapabilityCatalogSource({
    hostBaseUrl: "http://catalog.test",
    registrations: [],
    machine,
    revitCommands: async () => projectRevitCommandRows(await read(), target.session),
  });
  await source.search({ documentKey: key, bridgeSessionId: target.session }, "revit", true);
  const routes = createPeRoutes({
    registrations: [],
    store: {
      getState: async () => null,
      ...memoryLanding(),
      moveState: async () => false,
      setState: async () => {},
    },
    capabilityCatalog: source,
  });
  const { window, document, sent } = page(
    async (url) => {
      if (url.pathname === "/pages/todo/find") {
        // As the host's find door crosses: the load's document, in the session it is open in.
        const crossed = new URL(`http://catalog.test/pe/capabilities${url.search}`);
        crossed.searchParams.set("target", key);
        crossed.searchParams.set("session", target.session);
        return foundFor(target, await (await routes.fetch(new Request(crossed))).json());
      }
    },
    { html: body, document: key },
  );
  try {
    // Start the slow read on the same scope the shipped Page uses for all-actions search.
    const url = new URL("http://catalog.test/pe/capabilities");
    url.search = new URLSearchParams({
      target: key,
      session: target.session,
      actions: "true",
      limit: "500",
    }).toString();
    let broad: unknown;
    void routes
      .fetch(new Request(url))
      .then((reply) => reply.json())
      .then((value) => (broad = value));
    quickCommandPopover(window);
    window.eval(document.querySelector("script:not([src])")!.textContent!);
    const input = document.querySelector<HTMLInputElement>("#cmd")!;
    for (const query of ["wa", "wal", "wall"]) {
      const askedAt = Date.now();
      input.value = query;
      input.dispatchEvent(new window.Event("input"));
      await vi.advanceTimersByTimeAsync(0);
      // The match is the <pe-do> option itself (role=option, aria-disabled), not a nested button.
      const button = document.querySelector<HTMLElement>('pe-do[key="revit:ID_WALL"]');
      expect(
        button?.getAttribute("aria-disabled"),
        JSON.stringify({
          query,
          note: document.querySelector("#why")?.textContent,
          keys: [...document.querySelectorAll("pe-do")].map((row) => row.getAttribute("key")),
          sent: sent.map(({ url }) => url),
          ops: ops.mock.calls.length,
        }),
      ).toBe("false");
      expect(button?.textContent).toBe("Wall");
      expect(document.querySelector("#matches pe-do")?.getAttribute("key")).toBe("revit:ID_WALL");
      expect(Date.now() - askedAt).toBeLessThanOrEqual(150);
      await vi.advanceTimersByTimeAsync(250);
    }
    let filtered: unknown;
    void Promise.resolve(window.eval('pe.find("wall", { kind: "revit" })')).then(
      (value) => (filtered = value),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(filtered).toMatchObject({
      capabilities: [
        expect.objectContaining({ key: "revit:ID_WALL", availability: { state: "available" } }),
      ],
      sources: { "Revit commands": { state: "ready" } },
    });
    expect(broad).toMatchObject({
      sources: { catalog: { state: "unknown", reason: "Reading native operations." } },
      capabilities: expect.arrayContaining([expect.objectContaining({ key: "revit:ID_WALL" })]),
    });
    expect(ops).toHaveBeenCalledTimes(1);
    expect(machine).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    const done = await source.search(
      { documentKey: key, bridgeSessionId: target.session },
      "actions",
    );
    expect(done.sources.catalog).toEqual({ state: "ready" });
  } finally {
    window.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
