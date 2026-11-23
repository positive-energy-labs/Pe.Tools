import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gestures, openBrowser } from "@pe/browser";
import { createServer } from "vite-plus";

// Run from the repository root with machine.py run browser.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(process.argv[2] ?? join(root, ".artifacts/s0"));
const traceKey = "pe:s0-trace";
const html = `<!doctype html><title>Router entry history</title>
<button id="router-noop">Router no-op</button>
<button id="double">Push twice</button>
<button id="replace">Replace</button>
<button id="back">Back</button>
<button id="forward">Forward</button>
<button id="branch">Branch</button>
<button id="reject">Reject push</button>
<button id="reject-forward">Reject forward</button>
<button id="record">Record filter</button>
<script type="module">
  import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
  import { createRouterEntryHistory } from "/src/shell/router-entry-history.ts";
  const key = ${JSON.stringify(traceKey)};
  if (!sessionStorage.getItem(key)) {
    history.replaceState({ legacy: true }, "", "/legacy");
    history.pushState({ original: true }, "", "/");
  }
  const port = createRouterEntryHistory(window, (event) => {
    const trace = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    trace.push({
      ...event,
      native: history.state.peRouterEntry,
      cursor: navigation.currentEntry.index + 1,
      nativeUrls: navigation.entries().map((entry) => new URL(entry.url).pathname),
    });
    sessionStorage.setItem(key, JSON.stringify(trace));
  });
  let rejectForward = false;
  port.block({
    enableBeforeUnload: false,
    blockerFn: async ({ action, nextLocation }) =>
      nextLocation.pathname === "/forbidden" || (action === "FORWARD" && rejectForward),
  });
  const bind = (id, action) => document.getElementById(id).addEventListener("click", action);
  const root = createRootRoute();
  const index = createRoute({ getParentRoute: () => root, path: "/" });
  const router = createRouter({ routeTree: root.addChildren([index]), history: port });
  bind("router-noop", async () => {
    await router.navigate({ to: "/", state: { original: true } });
    document.getElementById("router-noop").dataset.done = "";
  });
  bind("double", () => {
    port.push("/");
    port.push("/other", port.location.state);
  });
  bind("replace", () => port.replace(port.location.pathname === "/" ? "/other" : "/"));
  bind("back", () => port.back());
  bind("forward", () => port.forward());
  bind("branch", () => port.push("/other", port.location.state));
  bind("reject", () => port.push("/forbidden"));
  bind("reject-forward", () => {
    rejectForward = true;
    port.forward();
  });
  bind("record", () => {
    port.replace("/legacy?filter=mine", port.location.state, { ignoreBlocker: true });
    port.recordEntryFields("legacy owner", ["filter"]);
  });
  for (const button of document.querySelectorAll("button")) button.dataset.ready = "";
</script>`;

type Token = {
  id: string;
  claimed: boolean;
  lineage: Record<string, { family: string | null; value: string }>;
};
type EntryEvent = {
  kind: string;
  rejectedTraversal?: string;
  href: string;
  token: Token;
  native: Token;
  cursor: number;
  nativeUrls: string[];
};

await mkdir(output, { recursive: true });
const server = await createServer({
  root: fileURLToPath(new URL("../../apps/web", import.meta.url)),
  configFile: false,
  appType: "custom",
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "router-entry-history-fixture",
      configureServer(server) {
        return () =>
          server.middlewares.use(async (req, res) => {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(await server.transformIndexHtml(req.url ?? "/", html));
          });
      },
    },
  ],
});

try {
  await server.listen();
  const browser = await openBrowser({ mode: "headless", home: join(output, "browser") });
  try {
    const page = await browser.page({ url: server.resolvedUrls!.local[0] });
    const errors: unknown[] = [];
    const stop = page.subscribe((event) => {
      if (event.method === "Runtime.exceptionThrown") errors.push(event.params);
    });
    await page.send("Runtime.enable");
    const trace = () =>
      page.evaluate(
        (key) => JSON.parse(sessionStorage.getItem(key) ?? "[]") as EntryEvent[],
        traceKey,
      );
    const until = async <T>(read: () => Promise<T | undefined>, message: string) => {
      for (let i = 0; i < 200; i++) {
        try {
          const value = await read();
          if (value !== undefined) return value;
        } catch (error) {
          // Reload may replace the context while this read is pending.
          if (!/context|navigation/i.test(String(error))) throw error;
        }
        await delay(25);
      }
      assert.fail(`${message}: ${JSON.stringify(errors)}`);
    };
    const settled = (count: number) =>
      until(async () => {
        const rows = await trace();
        if (rows.length >= count) return rows;
      }, `expected ${count} trace events`);
    const current = async (cursor: number, urls: string[]) => {
      const raw = await page.send("Page.getNavigationHistory");
      const native = await page.evaluate(() => ({
        state: history.state as { peRouterEntry: Token; original?: boolean; legacy?: boolean },
        length: history.length,
      }));
      // CDP can include the blank target page. Only the fixture origin owns the journey stack.
      const entries = raw.entries.filter((entry) =>
        entry.url.startsWith(server.resolvedUrls!.local[0]!),
      );
      assert.deepEqual(
        entries.map(({ url }) => new URL(url).pathname),
        urls,
      );
      assert.equal(raw.entries[raw.currentIndex]?.id, entries[cursor - 1]?.id);
      assert.equal(native.length, raw.entries.length);
      assert.equal(native.state.peRouterEntry.claimed, true);
      return native.state;
    };
    const click = async (id: string, count: number) => {
      const result = await gestures(page).click(`#${id}[data-ready]`);
      assert.equal(result.outcome, "done", JSON.stringify(result));
      return settled(count);
    };

    await settled(1);
    const initial = await current(2, ["/legacy", "/"]);
    assert.equal(initial.original, true);
    await click("router-noop", 1);
    await until(
      () =>
        page
          .evaluate(() => (document.querySelector("#router-noop[data-done]") ? true : null))
          .then((done) => done ?? undefined),
      "expected the identical router commit to settle",
    );
    assert.equal((await trace()).length, 1);
    assert.deepEqual((await current(2, ["/legacy", "/"])).peRouterEntry, initial.peRouterEntry);

    const pushed = await click("double", 3);
    const first = pushed[1]!.token;
    const second = pushed[2]!.token;
    assert.equal(new Set([initial.peRouterEntry.id, first.id, second.id]).size, 3);
    assert.equal(pushed[1]!.href, "/");
    assert.deepEqual((await current(4, ["/legacy", "/", "/", "/other"])).peRouterEntry, second);

    await click("replace", 4);
    assert.deepEqual((await current(4, ["/legacy", "/", "/", "/"])).peRouterEntry, second);
    await page.send("Page.reload");
    await settled(5);
    assert.deepEqual((await current(4, ["/legacy", "/", "/", "/"])).peRouterEntry, second);

    await click("back", 6);
    assert.deepEqual((await current(3, ["/legacy", "/", "/", "/"])).peRouterEntry, first);
    await click("replace", 7);
    assert.deepEqual((await current(3, ["/legacy", "/", "/other", "/"])).peRouterEntry, first);
    await page.send("Page.reload");
    await settled(8);
    assert.deepEqual((await current(3, ["/legacy", "/", "/other", "/"])).peRouterEntry, first);

    await click("reject-forward", 9);
    assert.deepEqual((await current(3, ["/legacy", "/", "/other", "/"])).peRouterEntry, first);
    // A reload clears the fixture's one-document refusal setting.
    await page.send("Page.reload");
    await settled(10);
    await click("forward", 11);
    assert.deepEqual((await current(4, ["/legacy", "/", "/other", "/"])).peRouterEntry, second);
    await click("back", 12);
    await click("branch", 13);
    const branch = (await current(4, ["/legacy", "/", "/other", "/other"])).peRouterEntry;
    assert.ok(![initial.peRouterEntry.id, first.id, second.id].includes(branch.id));
    await click("reject", 14);
    assert.deepEqual(
      (await current(4, ["/legacy", "/", "/other", "/other"])).peRouterEntry,
      branch,
    );

    await click("back", 15);
    await click("back", 16);
    await click("back", 17);
    const legacy = await current(1, ["/legacy", "/", "/other", "/other"]);
    assert.equal(legacy.legacy, true);
    assert.ok(
      ![initial.peRouterEntry.id, first.id, second.id, branch.id].includes(legacy.peRouterEntry.id),
    );
    await click("forward", 18);
    await click("back", 19);
    assert.deepEqual(
      (await current(1, ["/legacy", "/", "/other", "/other"])).peRouterEntry,
      legacy.peRouterEntry,
    );
    await click("record", 21);
    const recorded = (await current(1, ["/legacy", "/", "/other", "/other"])).peRouterEntry;
    assert.equal(recorded.id, legacy.peRouterEntry.id);
    assert.deepEqual(recorded.lineage, { filter: { family: "legacy owner", value: "mine" } });
    await click("forward", 22);
    assert.deepEqual(
      (await current(2, ["/legacy", "/", "/other", "/other"])).peRouterEntry.lineage,
      {},
    );
    const rows = await click("back", 23);
    assert.deepEqual(
      (await current(1, ["/legacy", "/", "/other", "/other"])).peRouterEntry,
      recorded,
    );
    for (const row of rows) assert.deepEqual(row.token, row.native);
    assert.deepEqual(errors, []);

    await writeFile(join(output, "router-entry-trace.json"), JSON.stringify(rows, null, 2) + "\n");
    const ids = new Map<string, number>();
    const fit = (row: EntryEvent, i: number) => {
      if (!ids.has(row.token.id)) ids.set(row.token.id, ids.size + 1);
      const kind =
        row.kind === "reach"
          ? i === 0
            ? "init"
            : "reload"
          : row.rejectedTraversal
            ? `reject-${row.rejectedTraversal.toLowerCase()}`
            : row.kind.toLowerCase();
      const url = (href: string) => (href === "/other" ? 1 : 0);
      const lineage = ["filter", "selection"]
        .map((field) => `${field} |-> ${field in row.token.lineage ? 1 : 0}`)
        .join(", ");
      const token = `[id |-> ${ids.get(row.token.id)}, claimed |-> ${String(row.token.claimed).toUpperCase()}, lineage |-> [${lineage}]]`;
      return `[kind |-> "${kind}", cursor |-> ${row.cursor}, urls |-> <<${row.nativeUrls.map(url).join(", ")}>>, token |-> ${token}]`;
    };
    const replay = `---- MODULE RouterEntryHistoryBrowserTrace ----\nBrowserTrace == <<\n  ${rows.map(fit).join(",\n  ")}\n>>\n====\n`;
    await writeFile(join(output, "RouterEntryHistoryBrowserTrace.tla"), replay);
    const fixture = await readFile(
      join(root, "ts/tools/kernel-tla/models/RouterEntryHistoryBrowserTrace.tla"),
      "utf8",
    );
    assert.equal(replay, fixture.replaceAll("\r\n", "\n"));
    console.log(
      `PASS router entry history: ${rows.length} Chromium observations matched native entries and tokens`,
    );
    stop();
    await page.close();
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
