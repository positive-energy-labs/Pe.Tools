import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openBrowser, type BrowserPage } from "@pe/browser";
import { exited, stopOwned, wait } from "./owned-runtime.ts";

const p3 = process.env.T3CODE_PE_DIR;
assert.ok(p3, "Set T3CODE_PE_DIR to a built p3 checkout");
const root = await mkdtemp(join(tmpdir(), "pe-page-two-tabs-"));
const home = join(root, "home");
const slug = "credential-two-tabs";
const fixture = `<!doctype html>
<title>Page credential witness</title>
<style>body{margin:0}button{position:fixed;inset:0;width:100vw;height:100vh}</style>
<button disabled>Record a note</button>
<script src="/pages/pe.js"></script>
<script>
  const documentId = String(crypto.getRandomValues(new Uint32Array(2)));
  const kernel = pe.state({
    base: 0, reduce: (count) => count + 1, render: () => {},
    describe: () => documentId,
  });
  const button = document.querySelector("button");
  button.addEventListener("click", async () => {
    await (await kernel).fire({type: "note", documentId});
  });
  kernel.then(() => { button.disabled = false; });
</script>`;

type PageState = {
  text: string | null;
  events: { origin: string; event: { type: string; documentId: string } }[];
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
      const { text } = await readState(origin);
      return text && text !== previous ? text : undefined;
    },
    "sandboxed Page wrote a new document ID",
    30_000,
  );
}

async function write(tab: BrowserPage, origin: string, documentId: string) {
  await tab.send("Page.bringToFront");
  const point = await tab.evaluate((pageSlug) => {
    const frame = document.querySelector(`iframe[title="Page ${pageSlug}"]`);
    const box = frame?.getBoundingClientRect();
    if (!box || !box.width || !box.height) return null;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    return document.elementFromPoint(x, y) === frame ? { x, y } : null;
  }, slug);
  assert.ok(point, `Page ${documentId} has an unobstructed write button`);
  await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  for (const type of ["mousePressed", "mouseReleased"] as const)
    await tab.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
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
    ["scripts/run-t3-pe.ts", "--t3-dir", resolve(p3), "--frontend", "--no-revit", "--no-tray"],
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
        return /Browser: (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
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
console.log("Two p3 Chromium Page tabs committed independent writes after the second load.");
