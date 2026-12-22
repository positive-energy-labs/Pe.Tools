import assert from "node:assert/strict";
import { gestures, type BrowserPage } from "@pe/browser";
import { wait } from "./owned-runtime.ts";

const slug = "opened-visible";
const selector = `iframe[title="Page ${slug}"]`;
export const focusFixture = `
<form><label for="field"><span>Name</span></label><input id="field"><button>Submit</button></form>
<button id="plain">Plain</button>
<span data-pe-keep-focus><button id="keep">Keep</button></span>
<button id="move">Edit name</button>
<button id="signal" data-pe-keep-focus>Signal</button>
<div contenteditable id="editor"><b>Editable</b></div>
<pe-do key="op:host.status">Host status</pe-do>
<script src="/pages/pe.js"></script>
<script>
  const field = document.querySelector("#field");
  const command = document.querySelector("pe-do");
  window.runStatus = async () => (await command.press().settled).state;
  command.addEventListener("click", event => {
    if (event.isTrusted) command.addEventListener("pe-do", e => document.body.dataset.result = e.detail.state, {once:true});
  });
  document.querySelector("#move").onclick = () => field.focus();
  document.querySelector("#signal").onclick = () => {
    parent.postMessage({pe:"page", kind:"refusal", code:"control", door:"focus", reason:"control"}, location.origin);
    pe.focusReturn();
  };
  field.form.onsubmit = e => { e.preventDefault(); document.body.dataset.submitted = field.value; };
  field.onkeydown = e => {
    if (e.key === "Escape" && !document.body.dataset.prevented) {
      e.preventDefault();
      document.body.dataset.prevented = e.defaultPrevented;
    }
  };
</script>`;

export async function clickFrame(tab: BrowserPage, pageSlug: string, control: string) {
  await tab.send("Page.bringToFront");
  const point = await tab.evaluate(
    (name, css) => {
      const frame = document.querySelector<HTMLIFrameElement>(`iframe[title="Page ${name}"]`)!;
      const doc = frame.contentDocument!;
      const target = doc.querySelector(css)!;
      const box = target.getBoundingClientRect();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const outer = frame.getBoundingClientRect();
      if (
        target.matches(":disabled") ||
        !target.contains(doc.elementFromPoint(x, y)) ||
        document.elementFromPoint(outer.x + x, outer.y + y) !== frame
      )
        return null;
      return { x: outer.x + x, y: outer.y + y };
    },
    pageSlug,
    control,
  );
  assert.ok(point, `Page control ${control} is unobstructed`);
  await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  for (const type of ["mousePressed", "mouseReleased"] as const)
    await tab.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
}

// Listen across the real Place handoff. The outgoing Page posts as its window is discarded.
export async function observeFocus(tab: BrowserPage, from: string) {
  await tab.evaluate(
    (previous, css) => {
      const old = document.querySelector<HTMLIFrameElement>(
        `iframe[title="Page ${previous}"]`,
      )!.contentWindow!;
      const pe = Reflect.get(old, "pe");
      old.addEventListener("pagehide", () => pe.focusReturn(), { once: true });
      const returns: unknown[] = [];
      Reflect.set(window, "focusReturns", returns);
      window.addEventListener("message", (event) => {
        if (event.data?.kind !== "pe.focus-return") return;
        const current = document.querySelector<HTMLIFrameElement>(css)?.contentWindow;
        returns.push({
          origin: event.origin,
          data: event.data,
          source:
            event.source === current ? "current" : event.source === old ? "previous" : "other",
          visibility: document.visibilityState,
        });
      });
      return true;
    },
    from,
    selector,
  );
}

export async function verifyFocus(tab: BrowserPage, other: BrowserPage, origin: string) {
  const errors: string[] = [];
  const authors: string[] = [];
  const unsubscribe = tab.subscribe(({ method, params }) => {
    if (
      method === "Runtime.exceptionThrown" ||
      (method === "Runtime.consoleAPICalled" && params.type === "error")
    )
      errors.push(method);
    if (method === "Network.responseReceived") {
      const { url, status } = params.response as { url: string; status: number };
      if (status >= 400) errors.push(`${status} ${new URL(url).pathname}`);
    }
    if (method === "Network.requestWillBeSent") {
      const { url, method, headers } = params.request as {
        url: string;
        method: string;
        headers: Record<string, string>;
      };
      if (method === "POST" && new URL(url).pathname === "/pe/do")
        authors.push(new Headers(headers).get("x-pe-page") ?? "");
    }
  });
  await tab.send("Runtime.enable");
  await tab.send("Network.enable");
  const keyboard = gestures(tab);
  const click = (control: string) => clickFrame(tab, slug, control);
  await wait(
    async () =>
      (await tab.evaluate((css) => {
        const frame = document.querySelector<HTMLIFrameElement>(css)!;
        return (
          location.pathname === "/page" &&
          document.documentElement.dataset.shell === "web" &&
          !frame.hasAttribute("sandbox") &&
          frame.contentWindow?.origin === location.origin &&
          !!frame.contentDocument?.querySelector('pe-do[data-state="ready"]')
        );
      }, selector)) || undefined,
    "same-origin unsandboxed Page is ready",
    15000,
  );

  // A posted marker behind the click timer drains earlier focus messages, including for zero counts.
  async function check(
    label: string,
    count: number,
    active?: string,
    source = "current",
    sender = origin,
  ) {
    const state = await tab.evaluate(
      async (css, checkBanner) => {
        const frame = document.querySelector<HTMLIFrameElement>(css)!;
        await new Promise<void>((resolve) => {
          function marker(event: MessageEvent) {
            if (event.source !== window || event.data !== "focus-drain") return;
            window.removeEventListener("message", marker);
            resolve();
          }
          window.addEventListener("message", marker);
          setTimeout(() => window.postMessage("focus-drain", location.origin));
        });
        if (checkBanner)
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        const doc = frame.contentDocument;
        return {
          returns: Reflect.get(window, "focusReturns").splice(0),
          active: doc?.activeElement?.id ?? "",
          prevented: doc?.body.dataset.prevented ?? "",
          submitted: doc?.body.dataset.submitted ?? "",
          refusal: document.querySelector("[data-refusal-code]")?.textContent ?? null,
          visibility: document.visibilityState,
        };
      },
      selector,
      source === "other" || sender === "null",
    );
    if (active !== undefined) assert.equal(state.active, active, label);
    assert.deepEqual(
      state.returns,
      Array.from({ length: count }, () => ({
        origin: sender,
        source,
        visibility: state.visibility,
        data: { kind: "pe.focus-return" },
      })),
      label,
    );
    console.log(label, JSON.stringify(state));
    return state;
  }
  const settle = async () => {
    const result = await tab.evaluate(
      (css) =>
        Reflect.get(document.querySelector<HTMLIFrameElement>(css)!.contentWindow!, "runStatus")(),
      selector,
    );
    assert.equal(result, "succeeded");
  };
  await check("replaced frame", 1, undefined, "previous");
  await click("#plain");
  await check("plain click", 1, "plain");
  await settle();
  await check("button settlement", 1, "plain");
  await other.send("Page.bringToFront");
  await settle();
  assert.equal((await check("hidden settlement", 0, "plain")).visibility, "hidden");
  await click("#keep");
  await check("keep region", 0, "keep");
  await click("#editor b");
  await check("editor child", 0, "editor");
  await click("label span");
  await check("label", 0, "field");
  await click("#move");
  await check("button to input", 0, "field");
  await click("#field");
  await keyboard.press("a");
  await check("input and typing", 0, "field");
  await keyboard.press("Escape");
  assert.equal((await check("prevented Escape", 0, "field")).prevented, "true");
  await keyboard.press("Escape");
  await check("Escape", 1, "field");
  await keyboard.press("Enter");
  assert.equal((await check("Enter", 1, "field")).submitted, "a");
  await settle();
  await check("input settlement", 0, "field");
  await tab.evaluate((css) => {
    Reflect.get(document.querySelector<HTMLIFrameElement>(css)!.contentWindow!, "pe").focusReturn();
    return true;
  }, selector);
  await check("explicit", 1, "field");
  await click("pe-do button");
  await wait(
    async () =>
      (await tab.evaluate(
        (css) =>
          document.querySelector<HTMLIFrameElement>(css)!.contentDocument!.body.dataset.result ===
          "succeeded",
        selector,
      )) || undefined,
    "trusted click ran host.status successfully",
    10000,
  );
  await check("trusted click plus settlement", 2);
  assert.deepEqual(authors, [slug, slug, slug, slug]);
  console.log("POST /pe/do Page authors", authors);

  // Refusals share the frame's source/origin check and have a visible result on web.
  // Native focus forwarding itself is observable only in a real Revit WebView2 pane.
  await click("#signal");
  await wait(
    async () =>
      (await tab.evaluate(
        () => document.querySelector("[data-refusal-code]")?.textContent === "control",
      )) || undefined,
    "current Page banner",
    5000,
  );
  await check("current sender", 1, "signal");
  await tab.evaluate(() => {
    window.postMessage(
      { pe: "page", kind: "refusal", code: "foreign", door: "focus", reason: "foreign" },
      location.origin,
    );
    window.postMessage({ kind: "pe.focus-return" }, location.origin);
    return true;
  });
  assert.equal((await check("different window", 1, "signal", "other")).refusal, "control");
  // Keep the frame's WindowProxy but change its document to an opaque origin.
  await tab.evaluate((css) => {
    const frame = document.querySelector<HTMLIFrameElement>(css)!;
    frame.contentWindow!.location.replace(
      "data:text/html," +
        encodeURIComponent(`<script>
      parent.postMessage({pe:"page", kind:"refusal", code:"opaque", door:"focus", reason:"opaque"}, "${location.origin}");
      parent.postMessage({kind:"pe.focus-return"}, "${location.origin}");
    </script>`),
    );
    return true;
  }, selector);
  await wait(
    async () =>
      (await tab.evaluate(() => Reflect.get(window, "focusReturns").length > 0)) || undefined,
    "opaque sender reached parent",
    5000,
  );
  assert.equal(
    (await check("different origin", 1, undefined, "current", "null")).refusal,
    "control",
  );
  unsubscribe();
  assert.deepEqual(errors, []);
}
