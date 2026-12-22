import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { globSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openBrowser, type BrowserPage } from "@pe/browser";
import { workTimelineSchema, type RouteStateWriteResult } from "@pe/host-contracts/agent";
import { clickFrame, focusFixture, observeFocus, verifyFocus } from "./page-focus-return.ts";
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
  await clickFrame(tab, slug, "#note");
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

function observeRequests(tab: BrowserPage) {
  const calls: [string, string | null][] = [];
  const retired: string[] = [];
  let runtime: string | null = null;
  const off = tab.subscribe(({ method, params }) => {
    if (method !== "Network.requestWillBeSent") return;
    const request = params.request as {
      url: string;
      headers: Record<string, string>;
      postData?: string;
    };
    const { pathname, searchParams } = new URL(request.url);
    const headers = new Headers(request.headers);
    runtime ??= headers.get("x-pe-runtime-service");
    if (/^\/pages\/[^/]+\/(call|act|find|actions)\b/.test(pathname)) retired.push(pathname);
    const page = headers.get("x-pe-page");
    if (pathname === "/pe/do" || pathname === "/call")
      calls.push([`${pathname} ${JSON.parse(request.postData!).key}`, page]);
    if (pathname === "/pe/reads/value" && request.postData?.includes("page-open"))
      calls.push([`/pe/reads/value ${JSON.parse(request.postData).read}`, page]);
    if (pathname === "/pe/capabilities" && searchParams.get("query") === "host.status")
      calls.push(["/pe/capabilities host.status", page]);
    if (pathname.startsWith("/pe/route-state/takeoffs/")) calls.push([pathname, page]);
  });
  return {
    service() {
      assert.ok(runtime);
      return runtime;
    },
    check(reopened: boolean) {
      off();
      console.log("Page requests", calls, "retired endpoints", retired);
      assert.deepEqual(retired, []);
      if (reopened)
        return assert.deepEqual(calls, [
          ["/pe/route-state/takeoffs/history", slug],
          ["/pe/route-state/takeoffs/history", slug],
          ["/pe/route-state/takeoffs/history", null],
        ]);
      assert.deepEqual(calls, [
        ["/pe/do op:host.status", slug],
        ["/pe/route-state/takeoffs/apply", slug],
        ["/pe/route-state/takeoffs/apply", null],
        ["/pe/capabilities host.status", slug],
        ["/call host.status", slug],
        ["/pe/do op:aps.auth.token", slug],
        ["/pe/reads/value host.resource", slug],
        ["/pe/do page:@pages/opened-visible", slug],
      ]);
    },
  };
}

async function verifyPageCalls(tab: BrowserPage, origin: string) {
  const result = await tab.evaluate(async (name) => {
    const frame = document.querySelector<HTMLIFrameElement>(
      `iframe[title="Page ${name}"]`,
    )!.contentWindow!;
    const pe = Reflect.get(frame, "pe");
    const found = await pe.find("host.status");
    await pe.read("host.status");
    const denied = await pe.do("op:aps.auth.token").then(
      () => null,
      (error: Error) => error.message,
    );
    return {
      origin: frame.origin,
      found: found.capabilities.some((row: { key: string }) => row.key === "op:host.status"),
      denied,
    };
  }, slug);
  console.log("Page origin, find and refusal", result);
  assert.equal(result.origin, origin);
  assert.equal(result.found, true);
  assert.match(result.denied, /Page cannot obtain the Autodesk token/);
}

async function verifyWork(tab: BrowserPage, service: string, reopened: boolean) {
  const key = { binding: "document", route: "takeoffs", target: "doc:page-two-tabs" };
  const works = [key];
  const url = (suffix = "") => `/pe/route-state/${key.route}${suffix}?target=${key.target}`;
  type Author = "page" | "human";
  const request = (by: Author, path: string, body?: unknown) =>
    tab.evaluate(
      async (name, runtime, author, endpoint, data) => {
        const frame = document.querySelector<HTMLIFrameElement>(
          `iframe[title="Page ${name}"]`,
        )!.contentWindow!;
        const send = author === "page" ? Reflect.get(frame, "pe").fetch : fetch;
        const response: Response = await send(endpoint, {
          headers: { "content-type": "application/json", "x-pe-runtime-service": runtime },
          method: data ? "POST" : "GET",
          body: data ?? undefined,
        });
        if (!response.ok) throw Error(`${endpoint}: ${response.status} ${await response.text()}`);
        // Decode in the parent realm so the browser driver receives a plain object.
        return JSON.parse(await response.text());
      },
      slug,
      service,
      by,
      path,
      body ? JSON.stringify(body) : null,
    );

  const page = ["Studio", "page"] as const;
  const human = ["Office", "human"] as const;
  async function check(revision: number, left: typeof page | null, right: typeof human | null) {
    const view = await request("human", url());
    const cells = ["room-1:name", "room-2:name"].map((id) => {
      const edit = view.doc.edits[id]?.edit;
      return edit ? [edit.value, edit.by] : null;
    });
    console.log("Work", view.revision, cells);
    assert.equal(view.revision, revision);
    assert.deepEqual(cells, [left, right]);
  }
  async function submit(by: Author, suffix: string, body: unknown) {
    const answer: RouteStateWriteResult = await request(by, url(suffix), body);
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.equal(answer.write.by, by);
    assert.equal(answer.write.actor?.kind, by);
    if (answer.write.actor?.kind === "page")
      assert.equal(answer.write.actor.page, `page:@pages/${slug}`);
    console.log(suffix, by, answer.write.revision, answer.write.restoreOf ?? "");
  }
  if (!reopened) {
    for (const [by, expectedRevision, id, value] of [
      ["page", 0, "room-1:name", page[0]],
      ["human", 1, "room-2:name", human[0]],
    ] as const)
      await submit(by, "/apply", {
        expectedRevision,
        label: value,
        press: crypto.randomUUID(),
        patches: [{ path: ["edits", id, "edit"], value: { value } }],
      });
    return check(2, page, human);
  }
  await check(2, page, human);
  async function step(by: Author, direction: "undo" | "redo") {
    const answer = await request(by, "/pe/reads/value", { read: "work.timeline", args: { works } });
    const timeline = workTimelineSchema.parse(answer.value);
    assert.deepEqual(
      timeline.rows.flatMap((row) => (row.kind === "edit" ? [[row.label, row.by]] : [])),
      [page, human],
    );
    const expected = timeline[direction];
    assert.equal(expected?.label, by === "page" ? page[0] : human[0]);
    await submit(by, "/history", { works, direction, expected });
  }
  await step("page", "undo");
  await check(3, null, human);
  await step("page", "redo");
  await check(4, page, human);
  await step("human", "undo");
  await check(5, page, null);
}

async function prepare() {
  const directory = join(home, "Pages", slug);
  await mkdir(directory, { recursive: true });
  await mkdir(join(root, "firm"));
  await writeFile(join(directory, "index.html"), fixture);
  for (const visibility of ["hidden", "visible"]) {
    const next = join(home, "Pages", `opened-${visibility}`);
    await mkdir(next);
    await writeFile(
      join(next, "index.html"),
      `<!doctype html><p>Opened while ${visibility}</p>${visibility === "visible" ? focusFixture : ""}`,
    );
  }
}

async function visit(reopened: boolean) {
  const env = {
    ...process.env,
    PE_LANE: "dev",
    PE_HOST_RUNTIME_ROOT: join(root, "runtime"),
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
    console.log(output.match(/Plugin host pid=\d+/)?.[0], origin);
    const browser = await openBrowser({
      mode: "headless",
      home: join(root, reopened ? "fresh" : "browser"),
    });
    try {
      const first = await browser.page();
      const wire = observeRequests(first);
      await first.send("Network.enable");
      if (reopened) {
        await openPage(first, origin, null);
        assert.equal((await readState(origin)).events.length, 3);
        await verifyWork(first, wire.service(), true);
        wire.check(true);
        return;
      }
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
      await clickFrame(first, slug, "pe-do button");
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
      console.log(
        "Two tabs committed and replayed three events",
        firstDocument,
        secondDocument,
        observed.event,
      );
      await verifyWork(first, wire.service(), false);
      await verifyPageCalls(first, origin);
      await observeFocus(first, slug);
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
                document
                  .querySelector<HTMLIFrameElement>(`iframe[title="Page opened-${mode}"]`)
                  ?.contentDocument?.querySelector("p")?.innerText === `Opened while ${mode}`,
              result.place,
              visibility,
            )) || undefined,
          `the ${visibility} frame handed its exact Place back to the visible app`,
          10000,
        );
        console.log(`Rendered ${result.place} from the ${visibility} tab`);
      }
      wire.check(false);
      await verifyFocus(first, second, origin);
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
}

try {
  await prepare();
  await visit(false);
  const paths = globSync("**/pe.db", { cwd: root });
  assert.equal(paths.length, 1);
  const db = new DatabaseSync(join(root, paths[0]!), { readOnly: true });
  try {
    const actors = db
      .prepare(`SELECT json_extract(record_json, '$.actor.kind') AS kind,
      json_extract(record_json, '$.actor.page') AS page FROM work_edit ORDER BY revision`)
      .all();
    console.log("Stopped Host", paths[0], actors);
    assert.deepEqual(
      actors.map(({ kind, page }) => [kind, page]),
      [
        ["page", `page:@pages/${slug}`],
        ["human", null],
      ],
    );
  } finally {
    db.close();
  }
  await visit(true);
} finally {
  execFileSync("python", ["tools/clean.py", root], {
    cwd: new URL("../../../", import.meta.url),
    stdio: "inherit",
  });
}
console.log(
  "Two Chromium tabs replayed Page events and opened another Page. Page and person each undid their own Work after Host restart.",
);
