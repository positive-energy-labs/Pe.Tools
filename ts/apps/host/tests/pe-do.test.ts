import { JSDOM } from "jsdom";
import { describe, expect, it } from "vite-plus/test";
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

/** The served pe.js in a real DOM at /pages/todo/, with the host's answers and every request recorded. */
function page(answer: Answer, { framed = false, html = "" } = {}) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, {
    url: "http://127.0.0.1:5180/pages/todo/",
    runScripts: "outside-only",
  });
  const { window } = dom;
  const sent: { url: string; body: unknown }[] = [];
  const native: unknown[] = [];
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
    return (await answer(url, init)) ?? new Response(null, { status: 404 });
  };
  Object.assign(window, { Response, Headers, Request });
  Object.defineProperty(window, "crypto", { value: globalThis.crypto });
  // `top` and `parent` are unforgeable in a window, so a framed Page sees them through its own `window`.
  const frame = {
    postMessage: (message: unknown, origin: string) => parent.push({ message, origin }),
  };
  const own: Window = new Proxy(window, {
    get: (target, name) =>
      name === "top" || name === "parent" ? (framed ? frame : own) : Reflect.get(target, name),
  });
  Object.assign(window, {
    chrome: { webview: { postMessage: (message: unknown) => native.push(message) } },
    __frame: own,
  });
  window.eval(`((window) => {${pageLibrary("/pages/pe.js")!}})(window.__frame)`);
  return { window, document: window.document, sent, native, parent };
}
const settle = () => new Promise((ok) => setTimeout(ok, 0));
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((ok) => setTimeout(ok, 5));
  expect(check()).toBe(true);
};

describe("<pe-do>", () => {
  it("draws the exact key's row and sends one act per press while it runs", async () => {
    const key = "script:@witness/src/Witness.cs";
    const running = Promise.withResolvers<void>();
    const { document, sent } = page(async (url) => {
      if (url.pathname === "/pe/capabilities")
        return Response.json({ capabilities: [row(`${key}x`), row(key, { mode: "ReadOnly" })] });
      if (url.pathname === "/pages/todo/act")
        return Response.json({
          kind: "executed",
          result: { kind: "receipt", receipt: { id: "r1", state: "running" } },
        });
      if (url.pathname === "/actions") {
        await running.promise;
        return Response.json([
          { id: "r1", state: "succeeded", result: { status: "Succeeded", data: "witness" } },
        ]);
      }
    });
    document.body.innerHTML = `<pe-do key="${key}" mode="full"></pe-do>`;
    const element = document.querySelector<HTMLElement>("pe-do")!;
    const button = element.querySelector("button")!;
    await until(() => !button.disabled);
    expect(new URL(sent[0]!.url, "http://h").searchParams.get("key")).toBe(key);
    expect(button.textContent).toBe(`Title of ${key}`);
    expect(button.title).toBe(`About ${key}`);
    expect(element.querySelector("img")!.getAttribute("src")).toBe(
      "/pe/pod-icons/witness/icon.png",
    );
    const settled = new Promise<CustomEvent>((ok) =>
      element.addEventListener("pe-do", (event) => ok(event as CustomEvent)),
    );
    button.click();
    button.click();
    await until(() => element.getAttribute("aria-busy") === "true");
    button.click();
    running.resolve();
    const { detail } = await settled;
    expect(sent.filter(({ url }) => url === "/pages/todo/act")).toHaveLength(1);
    expect(sent.find(({ url }) => url === "/pages/todo/act")!.body).toMatchObject({
      key,
      mode: "full",
    });
    expect(detail).toMatchObject({ key, state: "succeeded", receipt: { id: "r1" } });
    expect(element.dataset.receipt).toBe("r1");
    expect(element.querySelector('[role="status"]')!.textContent).toBe("Done");
    expect(element.hasAttribute("aria-busy")).toBe(false);
  });

  it("shows the host's refusal and an unknown key in words, without a second send", async () => {
    const { document, sent } = page((url) => {
      if (url.pathname === "/pe/capabilities")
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
});

describe("Page focus return", () => {
  it("a top-level Page tells native on Escape and relays only its own frames", async () => {
    const { window, document, native } = page(() => undefined, { html: "<iframe></iframe>" });
    document.body.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(native).toEqual([{ kind: "pe.focus-return" }]);
    const frame = document.querySelector("iframe")!.contentWindow;
    const send = (source: unknown, origin = "http://127.0.0.1:5180") =>
      window.dispatchEvent(
        new window.MessageEvent("message", {
          data: { kind: "pe.focus-return" },
          origin,
          source: source as Window,
        }),
      );
    send(frame);
    send(window);
    send(frame, "http://elsewhere.example");
    await settle();
    expect(native).toHaveLength(2);
  });

  it("a framed Page tells its same-origin parent, never native", () => {
    const { window, document, native, parent } = page(() => undefined, { framed: true });
    document.body.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(native).toEqual([]);
    expect(parent).toEqual([
      { message: { kind: "pe.focus-return" }, origin: "http://127.0.0.1:5180" },
    ]);
  });
});
