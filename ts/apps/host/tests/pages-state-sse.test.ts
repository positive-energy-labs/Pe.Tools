import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { nativeViews } from "../src/page-native-view.ts";
import { preparePagePublication } from "../src/page-publication.ts";
import { createPagesHandler, pageLibrary } from "../src/pages-route.ts";
import { asCaller, human } from "./callers.ts";

const cleanup: string[] = [];
afterEach(async () => {
  closeAllSharedPeDbs();
  for (const dir of cleanup.splice(0))
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function makeTempRoot(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

/** Incrementally reads SSE frames (`event:` + `data:` blocks separated by `\n\n`). */
function createSseReader(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames: Array<{ event: string; data: string }> = [];

  const pump = async () => {
    const { value, done } = await reader.read();
    if (done) return false;
    buffer += decoder.decode(value, { stream: true });
    for (;;) {
      const idx = buffer.indexOf("\n\n");
      if (idx === -1) break;
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (raw.startsWith(":")) continue;
      let event = "message";
      const dataLines: string[] = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length) frames.push({ event, data: dataLines.join("\n") });
    }
    return true;
  };

  return {
    async next(predicate: (frame: { event: string; data: string }) => boolean, timeoutMs = 4_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = frames.findIndex(predicate);
        if (hit >= 0) return frames.splice(hit, 1)[0]!;
        const remaining = deadline - Date.now();
        if (remaining <= 0)
          throw new Error(`Timed out waiting for SSE frame; buffered=${JSON.stringify(frames)}`);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const ok = await Promise.race([
          pump(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("SSE read timed out")), remaining);
          }),
        ]).finally(() => clearTimeout(timer));
        if (!ok) throw new Error("SSE stream closed before expected frame arrived");
      }
    },
    buffered: () => [...frames],
    cancel: () => reader.cancel(),
  };
}

test("two handlers sharing one canonical slug deliver live SSE events without split-brain", async () => {
  const root = await makeTempRoot("pe-pages-sse-split-");
  const userPages = join(root, "user", "Pages");
  const projectPages = join(root, "project", "Pages");
  const stored = stateFixture(join(root, "state", "Pages"));
  await mkdir(join(userPages, "tour"), { recursive: true });
  await mkdir(projectPages, { recursive: true });
  await writeFile(join(userPages, "tour", "index.html"), "<!doctype html><title>Tour</title>");

  // Models two root-tuple scopes (e.g. with vs without a project pointer) on the same state root.
  const withProject = asCaller(
    human,
    createPagesHandler([userPages, projectPages], undefined, undefined, undefined, stored),
  );
  const withoutProject = asCaller(
    human,
    createPagesHandler([userPages], undefined, undefined, undefined, stored),
  );

  const abort = new AbortController();
  const sseRes = await withProject(
    new Request("http://127.0.0.1:5180/pages/tour/events", { signal: abort.signal }),
  );
  expect(sseRes.status).toBe(200);
  const sse = createSseReader(sseRes);

  try {
    // Wait until the stream is open by posting via the OTHER handler.
    const postRes = await withoutProject(
      new Request("http://127.0.0.1:5180/pages/tour/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "ping", from: "second-handler" }),
      }),
    );
    expect(postRes.status).toBe(201);

    const frame = await sse.next((f) => f.event === "message");
    const row = JSON.parse(frame.data) as { seq: number; event: { type: string; from: string } };
    expect(row.seq).toBe(1);
    expect(row.event).toEqual({ type: "ping", from: "second-handler" });
  } finally {
    abort.abort();
    await sse.cancel();
  }
});

test("relocating a canonical slug rebinds the folder watcher cleanly without dropping SSE subscribers", async () => {
  const root = await makeTempRoot("pe-pages-sse-reloc-");
  const homeAPages = join(root, "home-a", "Pages");
  const homeBPages = join(root, "home-b", "Pages");
  const stored = stateFixture(join(root, "state", "Pages"));
  await mkdir(join(homeAPages, "reloc"), { recursive: true });
  await mkdir(join(homeBPages, "reloc"), { recursive: true });
  await writeFile(
    join(homeAPages, "reloc", "index.html"),
    '<!doctype html><script type="application/json" id="pe-agent">{"old":"from home A"}</script>',
  );
  await writeFile(
    join(homeBPages, "reloc", "index.html"),
    '<!doctype html><script type="application/json" id="pe-agent">{"fresh":"from home B"}</script>',
  );

  const handlerA = asCaller(
    human,
    createPagesHandler([homeAPages], undefined, undefined, undefined, stored),
  );
  const handlerB = asCaller(
    human,
    createPagesHandler([homeBPages], undefined, undefined, undefined, stored),
  );

  const abort = new AbortController();
  const sseRes = await handlerA(
    new Request("http://127.0.0.1:5180/pages/reloc/events", { signal: abort.signal }),
  );
  expect(sseRes.status).toBe(200);
  const sse = createSseReader(sseRes);

  try {
    // Trigger relocation: handlerB resolves canonical slug `reloc` to homeBPages/reloc.
    const stateRes = await handlerB(new Request("http://127.0.0.1:5180/pages/reloc/state"));
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as { agent: Record<string, string> };
    expect(stateJson.agent).toEqual({ fresh: "from home B" });

    // Existing SSE subscriber stays attached across relocation.
    const postRes = await handlerB(
      new Request("http://127.0.0.1:5180/pages/reloc/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "after-reloc" }),
      }),
    );
    expect(postRes.status).toBe(201);
    const msg = await sse.next((f) => f.event === "message");
    expect(JSON.parse(msg.data).event).toEqual({ type: "after-reloc" });

    // Mutate a file in the OLD directory first, then a file in the NEW directory.
    // Because the old watcher was closed on rebind, only the NEW directory emits `event: file`.
    await writeFile(join(homeAPages, "reloc", "stale.js"), "console.log('old');");
    await new Promise((ok) => setTimeout(ok, 120));
    await writeFile(join(homeBPages, "reloc", "live.js"), "console.log('new');");

    const fileFrame = await sse.next((f) => f.event === "file");
    expect(JSON.parse(fileFrame.data)).toEqual({ path: "live.js" });
    expect(sse.buffered().some((f) => f.event === "file" && f.data.includes("stale.js"))).toBe(
      false,
    );
  } finally {
    abort.abort();
    await sse.cancel();
  }
});

test("retired export route is gone, publish validates without Edge capture, and revit-strip CSP/load tokens stay intact", async () => {
  const root = await makeTempRoot("pe-pages-contracts-");
  const pagesRoot = join(root, "Pages");
  const stored = stateFixture(join(root, "state", "Pages"));
  await mkdir(join(pagesRoot, "strip-page"), { recursive: true });
  await writeFile(
    join(pagesRoot, "strip-page", "index.html"),
    "<!doctype html><html><head><title>Strip</title></head><body>ok</body></html>",
  );

  // 1. P2: preparePagePublication validates HTML with zero Edge/screenshot capture.
  const prepared = await preparePagePublication(
    [pagesRoot],
    {
      kind: "page",
      slug: "published-no-capture",
      title: "No Capture",
      html: "<!doctype html><html><head><title>No Capture</title></head><body>hi</body></html>",
    },
    "http://127.0.0.1:5180",
    pageLibrary,
  );
  expect(prepared.input.slug).toBe("published-no-capture");
  expect("capture" in prepared).toBe(false);
  await expect(
    preparePagePublication(
      [pagesRoot],
      {
        kind: "page",
        slug: "bad-script",
        title: "Bad",
        html: "<!doctype html><html><body><script>function (</script></body></html>",
      },
      "http://127.0.0.1:5180",
      pageLibrary,
    ),
  ).rejects.toThrow();

  // 1b. Served pe.js omits retired pe.work and P4 pane-probe/pane-press while keeping focus-return & popover lift.
  const peJs = pageLibrary("/pages/pe.js");
  expect(peJs).toBeTruthy();
  expect(peJs).not.toContain("pe.work =");
  expect(peJs).not.toContain("pe.pane-probe");
  expect(peJs).not.toContain("pe.pane-presented");
  expect(peJs).toContain("pe.focus-return");
  expect(peJs).toContain("pe.strip-extent");

  // 2. P3: POST /pages/<slug>/export is retired (405 on unknown POST under page files).
  const views = nativeViews();
  const handler = asCaller(
    human,
    createPagesHandler([pagesRoot], undefined, undefined, undefined, stored, null, views),
  );
  const exportRes = await handler(
    new Request("http://127.0.0.1:5180/pages/strip-page/export", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  expect(exportRes.status).toBe(405);

  // 3. P4 preserved invariants: revit-strip registration + opaque-origin CSP + per-load token, no data-load.
  const credential = views.register({ surface: "revit-strip", session: "revit-session-1" });
  const docRes = await handler(
    new Request("http://127.0.0.1:5180/pages/strip-page/", {
      headers: {
        "sec-fetch-dest": "document",
        "x-pe-native-view": credential,
      },
    }),
  );
  expect(docRes.status).toBe(200);
  expect(docRes.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
  const html = await docRes.text();
  expect(html).toContain('<meta name="pe-page" content="page:@pages/strip-page">');
  expect(html).toContain('<meta name="pe-page-load" content="');
  expect(html).toContain('<meta name="pe-native-view" data-surface="revit-strip">');
  expect(html).not.toContain("data-load=");
});
