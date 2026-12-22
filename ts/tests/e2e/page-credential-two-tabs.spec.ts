import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBrowser, type BrowserPage } from "@pe/browser";
import {
  checkoutBrowserOrigin,
  checkoutHostArgs,
  exited,
  stopOwned,
  wait,
} from "./owned-runtime.ts";

const built = process.argv.includes("--built");
const root = await mkdtemp(join(tmpdir(), "pe-page-two-tabs-"));
const home = join(root, "home");
const slug = "credential-two-tabs";
const fixture = `<!doctype html>
<title>Page credential witness</title>
<style>
body{margin:0}
#note,pe-do button{position:fixed;left:0;width:100vw;height:50vh}
#note{top:0}
pe-do button{bottom:0}
</style>
<button id="note" disabled>Record a note</button>
<pe-do key="op:host.status">Host status</pe-do>
<script src="/pages/pe.js"></script>
<script>
  const documentId = String(crypto.getRandomValues(new Uint32Array(2)));
  document.body.dataset.documentId = documentId;
  const kernel = pe.state({
    base: 0, reduce: (count) => count + 1, render: count => document.body.dataset.count = count,
    describe: () => documentId,
  });
  const command = document.querySelector("pe-do");
  const button = document.querySelector("#note");
  button.addEventListener("click", async () => {
    await (await kernel).fire({type: "note", documentId});
  });
  kernel.then(() => {
    const ready = () => {
      if (command.dataset.state === "ready") {
        button.disabled = false;
        observer.disconnect();
      }
    };
    const observer = new MutationObserver(ready);
    observer.observe(command, { attributes: true, attributeFilter: ["data-state"] });
    ready();
  });
  command.addEventListener("pe-do", async ({ detail }) => {
    await (await kernel).fire({type: "host-status", documentId, state: detail.state});
  });
</script>`;

type PageState = {
  text: string | null;
  events: { origin: string; event: { type: string; documentId: string; state?: string } }[];
};

async function readState(origin: string): Promise<PageState> {
  const response = await fetch(`${origin}/pages/${slug}/state`, {
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function openPage(tab: BrowserPage, origin: string, previous: string | null) {
  const navigation = await tab.send("Page.navigate", { url: `${origin}/pages/${slug}/` });
  assert.equal(navigation.errorText, undefined);
  return wait(
    async () => {
      // Both tabs publish their text after every event. Match this frame's document too.
      const id = await tab.evaluate(
        (pageSlug) =>
          document.querySelector<HTMLIFrameElement>(`iframe[title="Page ${pageSlug}"]`)
            ?.contentDocument?.body?.dataset.documentId ?? null,
        slug,
      );
      return id && id !== previous && (await readState(origin)).text === id ? id : undefined;
    },
    "same-origin Page wrote a new document ID",
    30_000,
  );
}

async function clickFrame(tab: BrowserPage, vertical: number) {
  await tab.send("Page.bringToFront");
  const point = await tab.evaluate(
    (pageSlug, fraction) => {
      const frame = document.querySelector(`iframe[title="Page ${pageSlug}"]`);
      const box = frame?.getBoundingClientRect();
      if (!box || !box.width || !box.height) return null;
      const x = box.x + box.width / 2;
      const y = box.y + box.height * fraction;
      return document.elementFromPoint(x, y) === frame ? { x, y } : null;
    },
    slug,
    vertical,
  );
  assert.ok(point, "Page button has an unobstructed frame");
  await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  for (const type of ["mousePressed", "mouseReleased"] as const)
    await tab.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
}

async function write(tab: BrowserPage, origin: string, documentId: string) {
  // Observe the SPA's actual mounted frame. Native focus restoration requires a Revit pane.
  await tab.evaluate((pageSlug) => {
    const frame = document.querySelector<HTMLIFrameElement>(`iframe[title="Page ${pageSlug}"]`)!;
    function observe(event: MessageEvent) {
      if (event.data?.kind !== "pe.focus-return") return;
      window.removeEventListener("message", observe);
      Reflect.set(window, "focusMessage", {
        mounted: event.source === frame.contentWindow,
        origin: event.origin,
        data: event.data,
      });
    }
    window.addEventListener("message", observe);
    return true;
  }, slug);
  await clickFrame(tab, 0.25);
  const message = await wait(
    async () =>
      (await tab.evaluate(() => Reflect.get(window, "focusMessage") ?? null)) ?? undefined,
    "Page note click emitted a focus return",
    5000,
  );
  assert.deepEqual(message, { mounted: true, origin, data: { kind: "pe.focus-return" } });
  await wait(
    async () =>
      (await readState(origin)).events.find(({ event }) => event.documentId === documentId),
    `Page document ${documentId} committed its note`,
    15_000,
  );
}

try {
  const directory = join(home, "Pages", slug);
  await mkdir(directory, { recursive: true });
  await mkdir(join(root, "firm"));
  await writeFile(join(directory, "index.html"), fixture);
  for (const visibility of ["hidden", "visible"]) {
    const next = join(home, "Pages", `opened-${visibility}`);
    await mkdir(next);
    await writeFile(join(next, "index.html"), `<!doctype html><p>Opened while ${visibility}</p>`);
  }
  const env = {
    ...process.env,
    PE_LANE: "dev",
    PE_TOOLS_PRODUCT_HOME: home,
    PE_TOOLS_SHARED_ROOT: join(root, "firm"),
    LOCALAPPDATA: join(root, "local"),
    APPDATA: join(root, "appdata"),
  };
  for (const key of [
    "PE_TOOLS_HOST_SERVICE_NAME",
    "PE_TOOLS_HOST_BASE_URL",
    "PE_TOOLS_FRONTEND_BASE_URL",
    "PE_SERVICE_LEASE_PATH",
    "PE_TEST_HOME_ROOT",
  ] as const)
    Reflect.deleteProperty(env, key);
  const host = spawn(
    process.execPath,
    [...checkoutHostArgs(built), "--base-dir", join(root, "t3")],
    {
      cwd: new URL("../../apps/host/", import.meta.url),
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let output = "";
  let spawnError: Error | undefined;
  host.once("error", (error) => {
    spawnError = error;
  });
  const capture = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-96_000);
  };
  host.stdout?.on("data", capture);
  host.stderr?.on("data", capture);
  try {
    const origin = await wait(
      async () => {
        if (spawnError) throw spawnError;
        if (host.exitCode !== null || host.signalCode !== null)
          throw Error("p3 exited during startup");
        return checkoutBrowserOrigin(output, built);
      },
      "p3 frontend",
      180_000,
    );
    const browser = await openBrowser({ mode: "headless", home: join(root, "browser") });
    try {
      const first = await browser.page();
      const second = await browser.page();
      assert.notEqual(first.targetId, second.targetId);
      const firstDocument = await openPage(first, origin, null);
      const secondDocument = await openPage(second, origin, firstDocument);
      await write(first, origin, firstDocument);
      await write(second, origin, secondDocument);

      const { events } = await readState(origin);
      assert.deepEqual(
        events.map((row) => [row.origin, row.event]),
        [
          ["page", { type: "note", documentId: firstDocument }],
          ["page", { type: "note", documentId: secondDocument }],
        ],
      );
      await clickFrame(first, 0.75);
      const observed = await wait(
        async () =>
          (await readState(origin)).events.find(({ event }) => event.type === "host-status"),
        "same-origin <pe-do> received its host.status result and wrote it to Page state",
        15_000,
      );
      assert.deepEqual(observed.event, {
        type: "host-status",
        documentId: firstDocument,
        state: "succeeded",
      });
      const count = (tab: BrowserPage) =>
        tab.evaluate(
          (pageSlug) =>
            document.querySelector<HTMLIFrameElement>(`iframe[title="Page ${pageSlug}"]`)
              ?.contentDocument?.body?.dataset.count ?? null,
          slug,
        );
      await wait(
        async () => ((await count(second)) === "3" ? true : undefined),
        "the other tab applied the event stream",
        5000,
      );
      await openPage(second, origin, secondDocument);
      assert.equal(await count(second), "3", "a fresh Page replayed all three events");
      // A hidden shell pauses its feed. Check the acknowledged Place as soon as the tab
      // is visible again, then run the same handoff from the foreground.
      for (const [tab, visibility] of [
        [second, "hidden"],
        [first, "visible"],
      ] as const) {
        if (visibility === "visible") await tab.send("Page.bringToFront");
        const result = await tab.evaluate(
          async (pageSlug, mode) => {
            const frame = document.querySelector<HTMLIFrameElement>(
              `iframe[title="Page ${pageSlug}"]`,
            )!;
            const pe = Reflect.get(frame.contentWindow!, "pe");
            const pointers = await pe.read("host.resource", {
              kind: "thread-pointers",
              thread: "page-open",
            });
            const initial = document.visibilityState;
            const opened = await pe.do(`page:@pages/opened-${mode}`);
            return {
              thread: pointers.threadId,
              kind: opened.kind,
              place: opened.place.id,
              initial,
              acknowledged: document.visibilityState,
            };
          },
          slug,
          visibility,
        );
        assert.equal(result.initial, visibility);
        assert.equal(result.acknowledged, visibility);
        assert.equal(result.thread, "page-open");
        assert.equal(result.kind, "opened");
        if (visibility === "hidden") await tab.send("Page.bringToFront");
        await wait(
          async () =>
            (await tab.evaluate(
              (place, mode) =>
                document.visibilityState === "visible" &&
                new URL(location.href).searchParams.get("place") === place &&
                document.querySelector<HTMLIFrameElement>(`iframe[title="Page opened-${mode}"]`)
                  ?.contentDocument?.body?.innerText === `Opened while ${mode}`,
              result.place,
              visibility,
            )) || undefined,
          `the ${visibility} frame handed its exact Place back to the visible app`,
          10000,
        );
        console.log(`Rendered ${result.place} from the ${visibility} tab`);
      }
    } finally {
      await browser.close();
    }
  } catch (error) {
    console.error(output);
    throw error;
  } finally {
    if (host.connected) host.disconnect();
    if (!spawnError) await exited(host, 15_000).catch(() => stopOwned(host));
  }
} finally {
  execFileSync("python", ["tools/clean.py", root], {
    cwd: new URL("../../../", import.meta.url),
    stdio: "inherit",
  });
}
console.log(
  "Two Chromium tabs committed and replayed Page events, ran host.status, read thread pointers and opened another Page.",
);
