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
  const slowStarted = Promise.withResolvers<void>();
  const catalog = (capabilities: typeof rows) =>
    Response.json({
      capabilities,
      sources: { "Revit commands": { state: "ready" } },
      diagnostics: [],
    });
  const unresolved = Promise.withResolvers<void>();
  let pauseExactLookup = false;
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
      expect(url.searchParams.get("actions")).toBe("true");
      const key = url.searchParams.get("key");
      if (key) {
        if (pauseExactLookup) await unresolved.promise;
        return catalog(rows.filter((r) => r.key === key));
      }
      // The first, slower reply must never replace the newer words' matches.
      if (url.searchParams.get("query") === "wa") {
        slowStarted.resolve();
        await slow.promise;
        return catalog(rows.slice(0, 1));
      }
      return catalog(rows);
    }
    if (url.pathname.endsWith("/act")) {
      acts.push(JSON.parse(String(init.body)));
      return Response.json({ kind: "posted", commandId: "ID_WINDOW" });
    }
    return new Response(null, { status: 404 });
  };
  Object.assign(window, { Response, Headers, Request });
  Object.defineProperty(window, "crypto", { value: globalThis.crypto });
  Object.assign(window, { chrome: { webview: { postMessage: (m: unknown) => native.push(m) } } });
  // Chromium keeps document focus when a field blurs; JSDOM reports none, so model the browser.
  document.hasFocus = () => true;
  window.eval(pageLibrary("/pages/pe.js")!);
  window.eval(source.slice(source.lastIndexOf("<script>") + 8, source.lastIndexOf("</script>")));

  const input = document.querySelector<HTMLInputElement>("[data-pe-focus]")!;
  const type = (value: string) => {
    input.value = value;
    input.dispatchEvent(new window.Event("input"));
  };
  const key = (name: string) =>
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true }));
  const list = document.querySelector("#matches")!;
  const command = (index: number) => list.children[index]?.querySelector("pe-do");
  const titles = () => [...list.querySelectorAll("pe-do")].map((el) => el.textContent);
  input.focus();
  type("wa");
  await slowStarted.promise;
  type("win");
  await until(() => document.querySelectorAll('#matches pe-do[data-state="ready"]').length === 2);
  const shown = document.querySelector("#matches pe-do");
  slow.resolve();
  await new Promise((ok) => setTimeout(ok, 20));
  expect(document.querySelector("#matches pe-do")).toBe(shown);
  expect(titles()).toEqual(["Wall", "Window"]);
  expect(document.querySelector("#matches img")?.getAttribute("src")).toBe(
    "/pe/revit-icons/ID_WALL.png",
  );

  type("");
  pauseExactLookup = true;
  type("wal");
  key("Enter");
  expect(titles()).toEqual([]);
  expect(acts).toEqual([]);
  await until(() => command(0)?.getAttribute("data-state") === "resolving");
  key("Enter");
  expect(document.activeElement).toBe(input);
  expect(acts).toEqual([]);
  pauseExactLookup = false;
  unresolved.resolve();
  await until(() => document.querySelectorAll('#matches pe-do[data-state="ready"]').length === 2);

  key("ArrowDown");
  expect(input.getAttribute("aria-activedescendant")).toBe(list.children[1]?.id);
  expect(acts).toEqual([]);
  const first = command(0);
  const chosen = command(1)!;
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
  expect(command(1)).toBe(chosen);
  expect(command(0)).toBe(first);
  expect(click).not.toHaveBeenCalled();
  expect(chosen.querySelector('[role="status"]')?.textContent).toBe("Done");
  expect(input.value).toBe("wal");
  expect(acts).toMatchObject([
    { key: "revit:ID_WINDOW", expectedDocument: { key: target.key, fence: target.fence } },
  ]);
  expect(native).toEqual([{ kind: "pe.focus-return" }]);

  input.focus();
  type("win");
  await until(() => titles().length === 2);
  key("Escape");
  expect([input.value, titles()]).toEqual(["", []]);
  expect(native).toEqual([{ kind: "pe.focus-return" }, { kind: "pe.focus-return" }]);
  expect(acts).toHaveLength(1);
  window.close();
});
