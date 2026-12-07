import { readCredential, releaseCredential } from "@pe/host-contracts/credential-read";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it } from "vite-plus/test";
import { exportPage } from "../src/page-export.ts";
import { createPagesHandler } from "../src/pages-route.ts";
import { asCaller, human } from "./callers.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(html: string) {
  const root = await mkdtemp(join(tmpdir(), "pe-export-"));
  roots.push(root);
  const directory = join(root, "page");
  await mkdir(join(directory, "assets"), { recursive: true });
  await writeFile(join(directory, "index.html"), html);
  return { root, directory };
}
/** Exports are machine state: beside the fixture's Pages root, never inside the Page's folder. */
const exportsOf = (directory: string) => join(directory, "..", "state", "exports");
const basis = {
  page: "page:@pages/test",
  exportedAt: "2026-10-13T12:00:00.000Z",
  document: { key: "project:file:c:/model.rvt", title: "Model" },
  events: [
    {
      seq: 1,
      at: "2026-10-13T12:00:00.000Z",
      origin: "agent",
      event: { volts: 120, text: "</script>$&$1" },
    },
  ],
};

it("pins local scripts, imported CSS and relative assets, event log, document and exact source hashes", async () => {
  const { directory } = await fixture(
    '<head><link rel="stylesheet" href="assets/main.css"><script src="/pages/pe.js"></script><script src="app.js"></script></head><img src="assets/icon.svg">',
  );
  await writeFile(
    join(directory, "assets", "main.css"),
    '@import "more.css"; body{background:url(icon.svg)}',
  );
  await writeFile(join(directory, "assets", "more.css"), "body{color:red}");
  await writeFile(
    join(directory, "assets", "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  const app = 'window.marker = "$&$1</script>";';
  await writeFile(join(directory, "app.js"), app);
  const result = await exportPage({
    directory,
    exports: stateFixture(exportsOf(directory)),
    ...basis,
    library: async (path) =>
      path === "/pages/pe.js"
        ? readFile(new URL("../src/pages/pe.js", import.meta.url), "utf8")
        : path.endsWith(".js")
          ? "pe.kit = {}; pe.kitReady = Promise.resolve(pe.kit);"
          : "body{margin:0}",
  });
  expect(result.html).toContain("data:image/svg+xml;base64,");
  expect(result.html).toContain("body{color:red}");
  expect(result.html).toContain('window.marker = "$&$1<\\/script>"');
  expect(result.html).not.toContain('src="app.js"');
  expect(result.html).not.toContain("EventSource");
  expect(result.html).not.toContain("pe.read =");
  expect(result.provenance.document).toEqual(basis.document);
  expect(result.provenance.events).toEqual(basis.events);
  expect(result.provenance.files.find((file) => file.path === "app.js")?.sha256).toBe(
    createHash("sha256").update(app).digest("hex"),
  );
  expect(await readFile(result.path, "utf8")).toBe(result.html);
  expect(result.sha256).toBe(createHash("sha256").update(result.html).digest("hex"));
  const snapshot = /<script id="pe-export" type="application\/json">([\s\S]*?)<\/script>/.exec(
    result.html,
  )![1]!;
  const runtime = /<script>(\(\(\) => \{[\s\S]*?)<\/script>/.exec(result.html)![1]!;
  const window: {
    pe?: {
      state(k: unknown): Promise<unknown>;
      read?: unknown;
      target(...selector: unknown[]): Promise<unknown>;
    };
  } = {};
  runInNewContext(runtime, {
    window,
    document: {
      getElementById: (id: string) => (id === "pe-export" ? { textContent: snapshot } : null),
    },
  });
  const seen: unknown[] = [];
  const kernel = (await window.pe!.state({
    base: {},
    reduce: (_state: unknown, event: unknown, meta: unknown) => {
      seen.push(meta);
      return event;
    },
  })) as { state: unknown };
  expect(kernel.state).toEqual(basis.events[0]!.event);
  expect(seen).toEqual([{ origin: "agent", seq: 1, at: basis.events[0]!.at }]);
  expect(window.pe!.read).toBeUndefined();
  // Shipped Pages can inspect snapshot provenance without acquiring a live document.
  expect(typeof window.pe!.target).toBe("function");
  // An exported Page names its document by title alone; the key is a live address, not provenance shown.
  expect(await window.pe!.target()).toEqual({ title: "Model" });
});

it("downloads the same host-persisted artifact and rejects destination path injection", async () => {
  const { root, directory } = await fixture(
    "<head><title>Independent Page</title></head><p>presentation</p>",
  );
  const state = await mkdtemp(join(tmpdir(), "pe-export-state-"));
  roots.push(state);
  const handle = createPagesHandler(
    root,
    undefined,
    undefined,
    undefined,
    stateFixture(join(state, "Pages")),
  );
  const response = await handle(
    new Request("http://host/pages/page/export", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-disposition")).toBe('attachment; filename="page.html"');
  const html = await response.text();
  const hash = response.headers.get("x-pe-export-sha256")!;
  // The export is kept with the Page's state, keyed by the slug; the Page's own folder gains nothing.
  expect(await readFile(join(state, "Pages", "page", "exports", `${hash}.html`), "utf8")).toBe(
    html,
  );
  await expect(access(join(directory, ".state"))).rejects.toThrow();
  const manifest = JSON.parse(
    /<script id="pe-export" type="application\/json">([\s\S]*?)<\/script>/.exec(html)![1]!,
  );
  expect(manifest).not.toHaveProperty("snapshot");
  expect(manifest.events).toEqual([]);
  expect(manifest.document).toBeNull();
  const rejected = await handle(
    new Request("http://host/pages/page/export", {
      method: "POST",
      body: JSON.stringify({ path: "elsewhere.html" }),
    }),
  );
  expect(rejected.status).toBe(400);
  // A GET (a link, an image, a prefetch) is never an export and writes nothing.
  const fetched = await handle(new Request("http://host/pages/page/export"));
  expect(fetched.headers.get("x-pe-export-sha256")).toBeNull();
  expect(await readdir(join(state, "Pages", "page", "exports"))).toEqual([`${hash}.html`]);
});

it("a `.state` junction planted in a Page's folder is never followed: the export lands in machine state", async () => {
  const { root, directory } = await fixture("<p>hello</p>");
  const outside = join(root, "external");
  await mkdir(outside);
  await symlink(outside, join(directory, ".state"), "junction");
  const result = await exportPage({
    directory,
    exports: stateFixture(exportsOf(directory)),
    ...basis,
    library: async () => "",
  });
  expect(result.path).toBe(join(exportsOf(directory), `${result.sha256}.html`));
  await expect(readFile(join(outside, "exports"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  '<script src="https://cdn.test/app.js"></script>',
  '<script type="module">import x from "https://cdn.test/x.js"</script>',
  '<link rel="stylesheet" href="https://cdn.test/a.css">',
  "<script>import(variable)</script>",
])("refuses unsupported executable dependencies: %s", async (html) => {
  const { directory } = await fixture(html);
  await expect(
    exportPage({
      directory,
      exports: stateFixture(exportsOf(directory)),
      ...basis,
      library: async () => "",
    }),
  ).rejects.toThrow(/unsupported|external/i);
});

it("refuses traversal and symlinks outside the Page", async () => {
  const { root, directory } = await fixture('<script src="../outside.js"></script>');
  await writeFile(join(root, "outside.js"), "secret");
  await expect(
    exportPage({
      directory,
      exports: stateFixture(exportsOf(directory)),
      ...basis,
      library: async () => "",
    }),
  ).rejects.toThrow(/outside/i);
  const outside = join(root, "external");
  await mkdir(outside);
  await writeFile(join(outside, "outside.js"), "secret");
  await symlink(outside, join(directory, "assets", "linked"), "junction");
  await writeFile(
    join(directory, "index.html"),
    '<script src="assets/linked/outside.js"></script>',
  );
  await expect(
    exportPage({
      directory,
      exports: stateFixture(exportsOf(directory)),
      ...basis,
      library: async () => "",
    }),
  ).rejects.toThrow(/outside/i);
});

it("embeds local module dependencies as data URLs and preserves dollar expressions", async () => {
  const { directory } = await fixture('<script type="module" src="app.mjs"></script>');
  await writeFile(
    join(directory, "app.mjs"),
    'import { value } from "./value.mjs"; window.value=value;',
  );
  await writeFile(join(directory, "value.mjs"), 'export const value = "$&$1";');
  const result = await exportPage({
    directory,
    exports: stateFixture(exportsOf(directory)),
    ...basis,
    library: async () => "",
  });
  expect(result.html).toContain('from "data:text/javascript;base64,');
  expect(result.provenance.files.map((file) => file.path)).toContain("value.mjs");
});

it.each(["async", "defer"])(
  "refuses %s scripts rather than changing their execution order",
  async (flag) => {
    const { directory } = await fixture(`<script ${flag} src="app.js"></script>`);
    await writeFile(join(directory, "app.js"), "window.test = true;");
    await expect(
      exportPage({
        directory,
        exports: stateFixture(exportsOf(directory)),
        ...basis,
        library: async () => "",
      }),
    ).rejects.toThrow(/unsupported.*(?:async|defer)/i);
  },
);

it("masks a registered Page event credential in both the download and saved bytes", async () => {
  const { root } = await fixture("<html><head></head></html>");
  const state = await mkdtemp(join(tmpdir(), "pe-export-state-"));
  roots.push(state);
  const handle = asCaller(
    human,
    createPagesHandler(root, undefined, undefined, undefined, stateFixture(join(state, "Pages"))),
  );
  const key = "page-fixture-private-secret";
  readCredential("fixture:page-export", () => key);
  try {
    const event = await handle(
      new Request("http://host/pages/page/events", {
        method: "POST",
        body: JSON.stringify({ value: key }),
      }),
    );
    expect(event.status).toBe(201);
    const response = await handle(
      new Request("http://host/pages/page/export", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    const hash = response.headers.get("x-pe-export-sha256")!;
    expect(html).not.toContain(key);
    expect(html).toContain('"value":"[redacted]"');
    expect(await readFile(join(state, "Pages", "page", "exports", `${hash}.html`), "utf8")).toBe(
      html,
    );
  } finally {
    releaseCredential("fixture:page-export");
  }
});

it("handles > inside quoted attributes when rewriting scripts and assets", async () => {
  const { directory } = await fixture(
    '<img title="a > b" src="assets/icon.svg"><script data-expr="x > y" src="app.js"></script>',
  );
  await writeFile(
    join(directory, "assets", "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  await writeFile(join(directory, "app.js"), "window.gt = 2 > 1;");
  const result = await exportPage({
    directory,
    exports: stateFixture(exportsOf(directory)),
    ...basis,
    library: async () => "",
  });
  expect(result.html).toContain('title="a > b"');
  expect(result.html).toContain('src="data:image/svg+xml;base64,');
  expect(result.html).toContain("<script>window.gt = 2 > 1;</script>");
  expect(result.html).not.toContain('src="app.js"');
});

it("allows forbidden tag names inside comments and script strings while rejecting real elements", async () => {
  const { directory } = await fixture(
    '<!-- <iframe src="https://evil.test"></iframe> <base href="/"> --><script>const s = "<embed src=x><object data=y></object>";</script><p>ok</p>',
  );
  const result = await exportPage({
    directory,
    exports: stateFixture(exportsOf(directory)),
    ...basis,
    library: async () => "",
  });
  expect(result.html).toContain("<p>ok</p>");
  expect(result.html).toContain("<!-- <iframe");

  for (const bad of [
    '<iframe src="a.html"></iframe>',
    '<BASE href="/">',
    '<object data="a.bin"></object>',
    '<embed src="a.bin">',
    '<template><iframe src="a.html"></iframe></template>',
  ]) {
    const next = await fixture(bad);
    await expect(
      exportPage({
        directory: next.directory,
        exports: stateFixture(exportsOf(next.directory)),
        ...basis,
        library: async () => "",
      }),
    ).rejects.toThrow(/unsupported base, iframe, object or embed/i);
  }
});

it("rewrites only asset-reference attributes without corrupting matching alt or title values", async () => {
  const { directory } = await fixture(
    '<head><link rel="icon" title="assets/icon.svg" href="assets/icon.svg"></head><img alt="assets/icon.svg" src="assets/icon.svg">',
  );
  await writeFile(
    join(directory, "assets", "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  const result = await exportPage({
    directory,
    exports: stateFixture(exportsOf(directory)),
    ...basis,
    library: async () => "",
  });
  expect(result.html).toContain('alt="assets/icon.svg"');
  expect(result.html).toContain('title="assets/icon.svg"');
  expect(result.html).toContain('src="data:image/svg+xml;base64,');
  expect(result.html).toContain('href="data:image/svg+xml;base64,');
});

it("handles mixed-case, unquoted, single-quoted, and HTML-entity attributes", async () => {
  const { directory } = await fixture(
    `<LINK REL="Stylesheet" HREF='assets/main.css'><IMG SRC=assets/icon.svg><IMG SRC="assets/icon&#46;svg"><SCRIPT TYPE="Module" SRC='app.mjs'></SCRIPT>`,
  );
  await writeFile(join(directory, "assets", "main.css"), "body{color:blue}");
  await writeFile(
    join(directory, "assets", "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  await writeFile(join(directory, "app.mjs"), "export const ok = true;");
  const result = await exportPage({
    directory,
    exports: stateFixture(exportsOf(directory)),
    ...basis,
    library: async () => "",
  });
  expect(result.html).toContain("<style>body{color:blue}</style>");
  expect(result.html.match(/src="data:image\/svg\+xml;base64,/g)).toHaveLength(2);
  expect(result.html).toContain('<script type="module">export const ok = true;</script>');
});

it("injects CSP and #pe-export at fragment start vs inside <head> for full documents", async () => {
  const frag = await fixture("<!-- <head> --><p>fragment body</p>");
  const fragResult = await exportPage({
    directory: frag.directory,
    exports: stateFixture(exportsOf(frag.directory)),
    ...basis,
    library: async () => "",
  });
  expect(fragResult.html).toMatch(
    /^<meta http-equiv="Content-Security-Policy"[^>]*><script id="pe-export" type="application\/json">[\s\S]*?<\/script><!-- <head> --><p>fragment body<\/p>$/,
  );

  const doc = await fixture(
    "<!doctype html><html><head><title>Full Doc</title></head><body><p>doc body</p></body></html>",
  );
  const docResult = await exportPage({
    directory: doc.directory,
    exports: stateFixture(exportsOf(doc.directory)),
    ...basis,
    library: async () => "",
  });
  expect(docResult.html).toMatch(
    /^<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"[^>]*><script id="pe-export" type="application\/json">[\s\S]*?<\/script><title>Full Doc<\/title><\/head><body><p>doc body<\/p><\/body><\/html>$/,
  );
});
