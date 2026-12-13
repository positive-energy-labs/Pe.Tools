import { NodeHttpServer } from "@effect/platform-node";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Exit, Layer, Scope } from "effect";
import { HttpRouter } from "effect/http";
import { afterEach, expect, test } from "vite-plus/test";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { homes } from "@pe/host-contracts/node/product-paths";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { pageRefusalCodes } from "@pe/host-contracts/pe-api";
import { RequestIdentity } from "@pe/host-core/ports";
import { CommandRejected } from "@pe/host-internal/product";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import { homeWriteLog, undoHome } from "../src/home-apply.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { nativeViews } from "../src/page-native-view.ts";
import { pagePublicationExecutor, preparePagePublication } from "../src/page-publication.ts";
import { createPagesHandler, pageLibrary } from "../src/pages-route.ts";
import { type DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { asCaller, human } from "./callers.ts";
import { settle, settleExit } from "./effect-test.ts";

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

test("PUR-020 + PUR-024: absent-scope lookup preserves project watcher and never leaks project pe-agent declarations", async () => {
  const root = await makeTempRoot("pe-pages-pur020-");
  const userPages = join(root, "user", "Pages");
  const projectPages = join(root, "project", "Pages");
  const stored = stateFixture(join(root, "state", "Pages"));
  await mkdir(userPages, { recursive: true });
  await mkdir(join(projectPages, "drawing"), { recursive: true });
  await writeFile(
    join(projectPages, "drawing", "index.html"),
    '<!doctype html><title>Project Drawing</title><script type="application/json" id="pe-agent">{"ping":"project ping"}</script>',
  );

  // Project-scoped handler sees `drawing` in projectPages; user-only handler does NOT have it.
  const projectHandler = createPagesHandler(
    [userPages, projectPages],
    undefined,
    undefined,
    undefined,
    stored,
  );
  const userHandler = createPagesHandler([userPages], undefined, undefined, undefined, stored);
  const projectScoped = asCaller(human, projectHandler);
  const userOnly = asCaller(human, userHandler);
  const peaCaller = { kind: "pea", context: "ctx-pur024", thread: "thread-pur024" } as const;
  const userOnlyAgent = asCaller(peaCaller, userHandler);

  // 0. Before project SSE opens, user-only GET /state reports missing authored HTML under userPages.
  const beforeStateRes = await userOnly(new Request("http://127.0.0.1:5180/pages/drawing/state"));
  expect(beforeStateRes.status).toBe(200);
  const beforeState = (await beforeStateRes.json()) as {
    agent: Record<string, string>;
    agentError?: string;
  };
  expect(beforeState.agent).toEqual({});
  expect(beforeState.agentError).toContain(join(userPages, "drawing", "index.html"));

  const beforeAgentPost = await userOnlyAgent(
    new Request("http://127.0.0.1:5180/pages/drawing/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ping" }),
    }),
  );
  expect(beforeAgentPost.status).toBe(422);
  const beforeAgentBody = (await beforeAgentPost.json()) as { error?: string };
  expect(beforeAgentBody.error).toContain(join(userPages, "drawing", "index.html"));

  const abort = new AbortController();
  const sseRes = await projectScoped(
    new Request("http://127.0.0.1:5180/pages/drawing/events", { signal: abort.signal }),
  );
  expect(sseRes.status).toBe(200);
  const sse = createSseReader(sseRes);

  try {
    // 1. Real project write delivers before the absent-scope GET, and project GET reads project declarations.
    await writeFile(join(projectPages, "drawing", "before.js"), "console.log('before');");
    const beforeFrame = await sse.next((f) => f.event === "file");
    expect(JSON.parse(beforeFrame.data)).toEqual({ path: "before.js" });

    const projectStateRes = await projectScoped(
      new Request("http://127.0.0.1:5180/pages/drawing/state"),
    );
    expect(projectStateRes.status).toBe(200);
    const projectState = (await projectStateRes.json()) as {
      agent: Record<string, string>;
      agentError?: string;
    };
    expect(projectState.agent).toEqual({ ping: "project ping" });
    expect(projectState.agentError).toBeUndefined();

    // 2. After project SSE opened, user-only GET /state MUST return the exact same missing-authored-HTML result (zero project leak).
    const afterStateRes = await userOnly(new Request("http://127.0.0.1:5180/pages/drawing/state"));
    expect(afterStateRes.status).toBe(200);
    const afterState = (await afterStateRes.json()) as {
      agent: Record<string, string>;
      agentError?: string;
    };
    expect(afterState.agent).toEqual({});
    expect(afterState.agentError).toBe(beforeState.agentError);

    // Agent event declaration check on user-only handler also stays scoped to userPages (no project leak).
    const afterAgentPost = await userOnlyAgent(
      new Request("http://127.0.0.1:5180/pages/drawing/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "ping" }),
      }),
    );
    expect(afterAgentPost.status).toBe(422);
    const afterAgentBody = (await afterAgentPost.json()) as { error?: string };
    expect(afterAgentBody.error).toBe(beforeAgentBody.error);

    // 3. Next real project write MUST STILL deliver over the active SSE stream (watcher intact!).
    await writeFile(join(projectPages, "drawing", "after.js"), "console.log('after');");
    const afterFrame = await sse.next((f) => f.event === "file");
    expect(JSON.parse(afterFrame.data)).toEqual({ path: "after.js" });
  } finally {
    abort.abort();
    await sse.cancel();
  }
});

test("PUR-019: POST /pe/pages/publish records pe.db home_write rows, restores on undo by seq, and refuses stale CAS with 409 page.changed", async () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const isolatedStateDir = await makeTempRoot("pe-pages-pur019-");
  const baseOwnership = resolveDesktopHostConfig();
  const hostOwnership = {
    ...baseOwnership,
    rootPath: isolatedStateDir,
    stateTree: () => stateTree(isolatedStateDir),
  };
  const scope = Scope.makeUnsafe();
  const server = createServer();
  let port = 0;
  const latch = Deferred.makeUnsafe<void>();
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  const readRuntime: DesktopReadRuntime = {};
  const dbPath = desktopPeDbPath(hostOwnership);

  const coreLayer = desktopHostLayer(hostOwnership, {
    readRuntime,
    ports: {
      authorityDb: { path: dbPath },
      cacheDb: { path: join(isolatedStateDir, "cache.db") },
      blobs: { rootDir: join(isolatedStateDir, "blobs") },
      principalVerifier: { port: () => port },
    },
  });
  const { routes, services } = makePeAppLayer(
    {
      config: hostOwnership,
      coreLayer,
      readRuntime,
      port: 0,
      capabilities: { ...toDesktopCapabilities(hostOwnership), revit: false },
      lifecycle: { latch, handle },
      webRoot: null,
    },
    () => port,
  );
  const fullServices = services.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
  );
  const serviceContext = await settle(Layer.build(fullServices).pipe(Scope.provide(scope)));
  const serviceLayer = Layer.succeedContext(serviceContext);
  const httpEffect = await settle(
    HttpRouter.toHttpEffect(routes.pipe(Layer.provide(serviceLayer))).pipe(Scope.provide(scope)),
  );
  const handler = await settle(
    NodeHttpServer.makeHandler(httpEffect, { scope }).pipe(Effect.provide(serviceLayer)),
  );
  server.on("request", (req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind a port");
  port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const cliCaller = { kind: "human" as const, via: "cli" as const };
  const cliToken = mintContext(cliCaller);
  const authHeaders = {
    "content-type": "application/json",
    [HOST_CONTEXT_HEADER]: reveal(cliToken),
    [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
  };
  const userHome = homes().find((h) => h.tier === "user")!.root;
  const slug = `purger-review-${randomUUID().slice(0, 8)}`;
  const pageFile = join(userHome, "Pages", slug, "index.html");
  const relPath = `Pages/${slug}/index.html`;
  const htmlV1 = "<!doctype html><html><head><title>V1</title></head><body>version-1</body></html>";
  const htmlV2 = "<!doctype html><html><head><title>V2</title></head><body>version-2</body></html>";
  const htmlConcurrent =
    "<!doctype html><html><head><title>Concurrent</title></head><body>external-edit</body></html>";

  try {
    // 1. New publish returns 201, writes file, records real pe.db home_write row, and undoes cleanly by seq.
    const pub1 = await fetch(`${baseUrl}/pe/pages/publish`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ kind: "page", slug, title: "V1", html: htmlV1 }),
    });
    const pub1Body = (await pub1.json()) as Record<string, unknown>;
    expect(pub1.status, JSON.stringify(pub1Body)).toBe(201);
    expect(pub1Body).toMatchObject({
      ok: true,
      kind: "page",
      key: `page:@pages/${slug}`,
      slug,
      title: "V1",
    });
    expect("capture" in pub1Body).toBe(false);
    expect(await readFile(pageFile, "utf8")).toBe(htmlV1);

    const rowsAfter1 = (await homeWriteLog(serviceContext)).filter((r) => r.at.relPath === relPath);
    expect(rowsAfter1).toHaveLength(1);
    expect(rowsAfter1[0]!.priorSha256).toBeNull();
    expect(rowsAfter1[0]!.sha256).toBe(sha(htmlV1));

    const undo1 = await undoHome(serviceContext, rowsAfter1[0]!.seq, {
      requestId: randomUUID(),
      caller: cliCaller,
      readOnly: false,
    });
    expect(undo1.ok).toBe(true);
    expect(existsSync(pageFile)).toBe(false);

    // 2. Re-publish V1, then overwrite with V2 -> records home_write row and undo restores V1 byte-for-byte.
    const pub2 = await fetch(`${baseUrl}/pe/pages/publish`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ kind: "page", slug, title: "V1", html: htmlV1 }),
    });
    expect(pub2.status).toBe(201);

    const pub3 = await fetch(`${baseUrl}/pe/pages/publish`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ kind: "page", slug, title: "V2", html: htmlV2 }),
    });
    expect(pub3.status).toBe(201);
    expect(await readFile(pageFile, "utf8")).toBe(htmlV2);

    const rowsAfterOverwrite = (await homeWriteLog(serviceContext)).filter(
      (r) => r.at.relPath === relPath,
    );
    const overwriteRow = rowsAfterOverwrite.at(-1)!;
    expect(overwriteRow.priorSha256).toBe(sha(htmlV1));
    expect(overwriteRow.sha256).toBe(sha(htmlV2));

    const undoOverwrite = await undoHome(serviceContext, overwriteRow.seq, {
      requestId: randomUUID(),
      caller: cliCaller,
      readOnly: false,
    });
    expect(undoOverwrite.ok).toBe(true);
    expect(await readFile(pageFile, "utf8")).toBe(htmlV1);

    // 3. Stale CAS / concurrent edit between prepare and run refuses with 409 page.changed without corrupting file.
    const rowsBeforeCas = (await homeWriteLog(serviceContext)).filter(
      (r) => r.at.relPath === relPath,
    );
    const executor = pagePublicationExecutor([join(userHome, "Pages")], baseUrl, pageLibrary, {
      config: hostOwnership,
      homesServices: serviceContext,
    });
    const fakeContext = {
      admission: {
        id: randomUUID(),
        key: "page.publish",
        input: { kind: "page" as const, slug, title: "V2", html: htmlV2 },
        target: { kind: "host" as const },
      },
      caller: cliCaller,
    } as unknown as Parameters<typeof executor.bind>[0];
    const binding = await executor.bind(fakeContext);
    const prepared = await binding.prepare!();

    // Concurrent modification lands on disk after bind/prepare froze V1's SHA.
    await writeFile(pageFile, htmlConcurrent, "utf8");

    const exit = await settleExit(
      executor
        .run(fakeContext, {
          prepared,
          step: (_kind, _key, _input, work) => work(fakeContext.admission.id),
        } as Parameters<typeof executor.run>[1])
        .pipe(
          Effect.provideService(RequestIdentity, {
            requestId: fakeContext.admission.id,
            caller: cliCaller,
            readOnly: false,
          }),
          Effect.provide(serviceContext),
        ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err =
        exit.cause.reasons[0] && "error" in exit.cause.reasons[0]
          ? exit.cause.reasons[0].error
          : undefined;
      expect(err).toBeInstanceOf(CommandRejected);
      const rejected = err as CommandRejected;
      expect(rejected.status).toBe(409);
      expect(rejected.refusal).toMatchObject({ kind: "domain", code: pageRefusalCodes.changed });
    }
    expect(await readFile(pageFile, "utf8")).toBe(htmlConcurrent);
    const rowsAfterCas = (await homeWriteLog(serviceContext)).filter(
      (r) => r.at.relPath === relPath,
    );
    expect(rowsAfterCas).toHaveLength(rowsBeforeCas.length);
  } finally {
    retireContext(cliToken);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await settle(Scope.close(scope, Exit.void));
    await rm(join(userHome, "Pages", slug), { recursive: true, force: true });
  }
});
