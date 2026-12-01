import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BOUND, DOCUMENT_CHOOSER, WEB, journey } from "./cdp.ts";
import { pageAddress, pageFileTarget } from "../../packages/agent-contracts/src/contribution.ts";

// Supply the Page link and document B's title/key independently of the browser under test.
// With E2E_PEA_URL, activate the matching rendered Pea link. Otherwise paste the raw Page URL.
await journey("page-tool-document", async (page, step, dir) => {
  const link = new URL(process.env.E2E_PAGE_LINK ?? "/pages/chadds-duct-readiness/", WEB);
  const slug = /^\/pages\/([a-z0-9-]+)\/@[^/]+\/$/.exec(link.pathname)?.[1];
  const first = pageFileTarget(link.pathname);
  assert(slug && first, "PRECONDITION: E2E_PAGE_LINK must name a Page and document A");
  const second = process.env.E2E_TARGET_B;
  const title = process.env.E2E_DOC_B;
  assert(
    process.env.E2E_A_ONLY === "1" || (second && first !== second && title),
    "PRECONDITION: supply distinct E2E_TARGET_B and E2E_DOC_B, or set E2E_A_ONLY=1",
  );
  const artifacts = process.env.E2E_PAGE_ARTIFACT_DIR ?? dir;
  const frame = `iframe[title="Page ${slug}"]`;
  const src = () =>
    page.evaluate(
      (selector) => document.querySelector(selector)?.getAttribute("src") ?? null,
      frame,
    );
  const expectFrame = async (target: string) => {
    const expectedSrc = pageAddress(
      slug,
      target,
      Object.fromEntries(link.searchParams),
      link.hash.slice(1),
    );
    // The frame names the app's runtime owner, so the person's navigation mints its load (ADR 0062 rule 7).
    const owned = async () => {
      const actual = new URL((await src()) ?? "", "http://frame");
      const owner = actual.searchParams.get("peRuntimeService");
      actual.searchParams.delete("peRuntimeService");
      return owner ? actual.pathname + actual.search + actual.hash : null;
    };
    await page.until(
      async () => (await page.count(frame)) === 1 && (await owned()) === expectedSrc,
      `one visible Page iframe for ${target}`,
      20_000,
    );
    return src();
  };

  // The wire record: what Chromium actually sends for the Page, including from its own
  // out-of-process sandboxed frame (auto-attached). A redirect reuses its request id, so each id
  // keeps its hops in order. The load token's value is never written.
  type Hop = { session: string; method: string; url: string; status?: number };
  const hops = new Map<string, Hop[]>();
  const sent = new Map<string, Record<string, string>[]>();
  const session = (id?: string) => (id ? "page frame" : "app");
  page.onEvent((event) => {
    const params = event.params ?? {};
    const key = `${event.sessionId ?? ""}/${params.requestId}`;
    if (event.method === "Target.attachedToTarget")
      void page
        .send("Network.enable", {}, params.sessionId)
        .finally(() => page.send("Runtime.runIfWaitingForDebugger", {}, params.sessionId))
        .catch(() => {});
    if (event.method === "Network.requestWillBeSent") {
      const list = hops.get(key) ?? [];
      if (params.redirectResponse && list.length)
        list.at(-1)!.status = params.redirectResponse.status;
      list.push({
        session: session(event.sessionId),
        method: params.request.method,
        url: params.request.url,
      });
      hops.set(key, list);
    }
    if (event.method === "Network.requestWillBeSentExtraInfo")
      sent.set(key, [...(sent.get(key) ?? []), params.headers]);
    if (event.method === "Network.responseReceived") {
      const last = hops.get(key)?.at(-1);
      if (last) last.status = params.response.status;
    }
  });
  await page.send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });
  const wire = () =>
    [...hops].flatMap(([key, list]) =>
      list.flatMap((hop, i) => {
        const path = new URL(hop.url).pathname;
        if (!/^\/pages\//.test(path)) return [];
        const headers = sent.get(key)?.[i] ?? {};
        const header = (name: string) =>
          Object.entries(headers).find(([one]) => one.toLowerCase() === name)?.[1] ?? null;
        return [
          {
            from: hop.session,
            request: `${hop.method} ${path}`,
            status: hop.status ?? null,
            dest: header("sec-fetch-dest"),
            site: header("sec-fetch-site"),
            origin: header("origin"),
            referer: header("referer"),
            cookie: header("cookie") ? "present" : null,
            load: header("x-pe-page-load")
              ? "header"
              : /[?&]pe-page-load=/.test(hop.url)
                ? "query"
                : null,
          },
        ];
      }),
    );

  await page.send("Page.bringToFront");
  if (process.env.E2E_PEA_URL) {
    await page.open(new URL(process.env.E2E_PEA_URL, WEB).href);
    if (process.env.E2E_PEA_FIXTURE_PROMPT) {
      const composer = 'textarea[aria-label="Message"],input[aria-label="Message"]';
      // A thread can open on the Desk with the chat folded into its rail.
      await page.until(
        async () => (await page.count(composer)) === 1 || (await page.has(/^chat$/i)),
        "the chat or its rail",
      );
      if ((await page.count(composer)) === 0) await page.click(/^chat$/i);
      await page.clickAt(composer);
      await page.type(process.env.E2E_PEA_FIXTURE_PROMPT);
      await page.click(/^send$/i);
    }
    const label = process.env.E2E_PAGE_LINK_LABEL ?? "See the readiness breakdown";
    await page.click(label, "[data-chat-transcript]");
  } else {
    await page.open(link.href);
  }
  await page.until(
    async () => new URL(await page.url()).pathname === "/page",
    "the Page tool address",
    30_000,
  );
  assert.deepEqual(new URL(await page.url()).searchParams.getAll("target"), [first]);
  step(`1 PASS — opened Page Place at ${await page.url()}`);
  step(`2 PASS — iframe src = ${await expectFrame(first)}`);
  await page.dump(artifacts, "page-target-a");
  if (process.env.E2E_A_ONLY === "1") {
    step("3 and 4 NOT RUN — no second document supplied");
    return;
  }

  // Retain the actual DOM object across the trusted picker gesture.
  await page.evaluate((selector) => {
    Object.defineProperty(window, "__pageJourneyOriginal", {
      value: document.querySelector(selector),
      configurable: true,
    });
    return true;
  }, frame);
  await page.clickAt(`${BOUND}, ${DOCUMENT_CHOOSER}`);
  const chooser = '[role="listbox"][aria-label="Open documents, this window\'s first"]';
  const option = new RegExp(`^${title!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`);
  await page.click(option, chooser);
  await page.until(
    async () => new URL(await page.url()).searchParams.get("target") === second,
    "the Page address to name document B",
  );
  step(`3 PASS — document chooser selected ${title} at ${await page.url()}`);
  const next = await expectFrame(second!);
  assert.equal(
    await page.evaluate((selector) => {
      const old = (window as Window & { __pageJourneyOriginal?: Element }).__pageJourneyOriginal;
      const replacement = document.querySelector(selector);
      return !!old && !old.isConnected && !!replacement && replacement !== old;
    }, frame),
    true,
    "the original iframe must be detached and its replacement must be a different element",
  );
  step(`4 PASS — new iframe src = ${next} and the old iframe is detached`);
  await page.dump(artifacts, "page-target-b");
  const framed = wire();
  // ADR 0062 rule 7: the app frame's navigation is the person's, so it mints the load the Page then
  // carries to its own doors. Exact rows only when the probe Page (pe.fetch of its state) is served.
  const navigations = framed.filter((row) => row.dest === "iframe" && row.request.endsWith("/"));
  assert.ok(navigations.length > 0, "the Page frame navigations must be recorded");
  for (const row of navigations) assert.equal(row.cookie, "present", `${row.request} cookie`);
  const doors = framed.filter(
    (row) => row.request.endsWith("/state") && row.request.startsWith("GET"),
  );
  for (const row of doors) assert.deepEqual([row.status, row.load], [200, "header"], row.request);
  step(
    `4b PASS — frame navigations carry the person's cookie; ${doors.length} state reads 200 on the load`,
  );

  // A Page visited top-level ("standalone") is never served there: it lands on its Place.
  hops.clear();
  sent.clear();
  await page.open(link.href);
  await page.until(
    async () => new URL(await page.url()).pathname === "/page",
    "the raw Page address to land on its Place",
    30_000,
  );
  await expectFrame(first);
  step(`5 PASS — top-level ${link.pathname} landed on ${await page.url()}`);
  await page.dump(artifacts, "page-standalone");
  await writeFile(
    join(artifacts, "page-headers.json"),
    JSON.stringify({ framed, standalone: wire() }, null, 2),
  );
});
