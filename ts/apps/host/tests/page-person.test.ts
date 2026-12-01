import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vite-plus/test";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import {
  callerOf,
  mintBrowserContext,
  mintPageLoad,
  pageLoadOf,
  PAGE_LOAD_HEADER,
  PAGE_LOAD_QUERY,
  takePageOpen,
} from "../src/control.ts";
import { createPagesHandler } from "../src/pages-route.ts";
import { nativeViewHeader, nativeViews } from "../src/page-native-view.ts";
import { readRequestIdentity, type IdentityOptions } from "../src/request-identity.ts";
import { asCaller, human, serviceHeaders } from "./callers.ts";

/*
 * ADR 0062 security rule: a Page request can never be the person. Pages shared the app's origin, so
 * a Page's fetch with `referrer: "/"` (or `parent.fetch`) carried the person's cookie and was minted
 * human (muse spike S1). With held acts as the only remaining gate, that would let a Page release
 * one. The fix is origin isolation, at two levels:
 * - the host serves every Page document sandboxed (an opaque origin), so the browser sends no
 *   cookie and the Page cannot script the app;
 * - the host never mints the person from an opaque-origin request, whatever it carries.
 * Mutant, run red once (2026-11-30, before the fix): both tests below failed; the opaque request
 * with Referer `/` was minted `human`, and the Page document carried no sandbox. A real Chromium
 * then showed a sandboxed Page sends no Referer at all (page-person.browser.test.ts), so the host
 * names a Page by the load it minted into the served document, not by its Referer.
 */
const port = 5180;
const base = `http://127.0.0.1:${port}`;
const cookie = mintBrowserContext({ kind: "local" }).split(";")[0]!;
/** What a sandboxed Page's request carries; the cookie is what a browser must not send, sent anyway. */
const sandboxed = (referer?: string) => ({
  host: `127.0.0.1:${port}`,
  origin: "null",
  "sec-fetch-site": "cross-site",
  cookie,
  ...serviceHeaders(),
  ...(referer ? { referer } : {}),
});
const options: IdentityOptions = {
  port: () => port,
  frontendOrigin: undefined,
  share: {
    read: async () => {
      throw Error("local requests never read sharing");
    },
    observe: () => {},
  },
};

test("a request from an opaque origin is a Page by its load, or no one, never the person", async () => {
  // No load: anonymous, whatever Referer or cookie it carries (Chromium sends neither from a Page).
  for (const referer of [`${base}/`, `${base}/pea`, `${base}/pages/probe/`, undefined]) {
    const minted = callerOf({ kind: "local" }, sandboxed(referer));
    expect(minted, referer).toEqual({ caller: { kind: "anonymous" } });
  }
  const load = mintPageLoad("page:@pages/probe", null);
  const loaded = { ...sandboxed(), [PAGE_LOAD_HEADER]: load };
  expect(callerOf({ kind: "local" }, loaded)).toEqual({
    caller: {
      kind: "page",
      page: "page:@pages/probe",
      load: { document: null, expiresAt: expect.any(Number) },
    },
  });
  // The load carries the document of the address it was served at, and that is the Page's document.
  const onA = mintPageLoad("page:@pages/probe", fixtureDocumentKey("a"));
  expect(callerOf({ kind: "local" }, { ...sandboxed(), [PAGE_LOAD_HEADER]: onA })).toMatchObject({
    caller: { load: { document: fixtureDocumentKey("a") } },
  });
  expect(await readRequestIdentity(loaded, "/pages/probe/state", options)).toMatchObject({
    caller: { kind: "page", page: "page:@pages/probe" },
  });
  // An event stream carries its load in the query.
  expect(
    await readRequestIdentity(
      sandboxed(),
      `/pages/probe/events?${PAGE_LOAD_QUERY}=${load}`,
      options,
    ),
  ).toMatchObject({ caller: { kind: "page", page: "page:@pages/probe" } });
  // An opaque origin with no load is another site's sandbox: refused, except a plain read of a
  // Page's static file (a module script it imports can carry no load), which mints no one.
  for (const [path, method] of [
    ["/pages/probe/state", "GET"],
    ["/pages/probe/", "GET"],
    ["/pages/probe/act", "POST"],
    ["/pages/probe/app.mjs", "POST"],
  ] as const)
    expect(await readRequestIdentity(sandboxed(), path, options, method), path).toMatchObject({
      refusal: { code: "identity.origin" },
    });
  expect(await readRequestIdentity(sandboxed(), "/pages/probe/app.mjs", options)).toMatchObject({
    caller: { kind: "anonymous" },
  });
  // A load expires.
  const old = mintPageLoad("page:@pages/probe", null, Date.now() - 25 * 60 * 60 * 1000);
  expect(callerOf({ kind: "local" }, { ...sandboxed(), [PAGE_LOAD_HEADER]: old })).toEqual({
    caller: { kind: "anonymous" },
  });
});

const cleanup: string[] = [];
afterAll(async () => {
  for (const dir of cleanup) await rm(dir, { recursive: true, force: true });
});

/** The app frame's navigation: from the app's own origin (review 3 finding 2). */
const appFrame = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" };

test("a stamped Revit iframe mints a view-bound load and its opaque acts need only that load", async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-page-native-view-"));
  cleanup.push(root);
  await mkdir(join(root, "probe"));
  await writeFile(join(root, "probe", "index.html"), "<title>Probe</title>");
  const views = nativeViews();
  const credential = views.register({ surface: "revit-pane", session: "revit-session" });
  const sent: unknown[] = [];
  const handle = createPagesHandler(
    root,
    undefined,
    {
      sessions: async () => [],
      forward: async (_path, _headers, body) => {
        sent.push(body);
        return Response.json({
          kind: "opened",
          destination: { kind: "tool", route: "settings", href: "/settings" },
        });
      },
    },
    undefined,
    stateFixture(join(root, "state")),
    undefined,
    views,
  );
  const target = fixtureDocumentKey("a");
  const url = `${base}/pages/probe/?target=${encodeURIComponent(target)}`;
  const frame = { "sec-fetch-dest": "iframe" };
  const loadOf = (html: string) => /<meta name="pe-page-load" content="([^"]+)">/.exec(html)?.[1];
  const bare = await asCaller(human, handle)(new Request(url, { headers: frame }));
  expect(loadOf(await bare.text())).toBeUndefined();
  const loaded = await asCaller(
    human,
    handle,
  )(new Request(url, { headers: { ...frame, [nativeViewHeader]: credential } }));
  const token = loadOf(await loaded.text());
  expect(pageLoadOf(token)).toMatchObject({
    page: "page:@pages/probe",
    target,
    view: { id: expect.any(String), surface: "revit-pane", session: "revit-session" },
  });
  expect(pageLoadOf(token)?.view?.id).not.toBe(credential);
  const opaque = { ...sandboxed(), [PAGE_LOAD_HEADER]: token! };
  const identity = await readRequestIdentity(opaque, "/pages/probe/act", options, "POST");
  expect(identity).toMatchObject({ caller: { kind: "page" } });
  if (!("caller" in identity)) throw Error(identity.refusal.detail);
  const response = await asCaller(
    identity.caller,
    handle,
  )(
    new Request(`${base}/pages/probe/act`, {
      method: "POST",
      headers: opaque,
      body: JSON.stringify({ key: "route:settings.open" }),
    }),
  );
  expect(sent).toEqual([expect.objectContaining({ surface: "revit-pane" })]);
  const { ticket } = await response.json();
  expect(takePageOpen(ticket, "page:@pages/other", target)).toBeUndefined();
  expect(takePageOpen(ticket, "page:@pages/probe", null)).toBeUndefined();
  expect(takePageOpen(ticket, "page:@pages/probe", target)).toBe("/settings");
  expect(takePageOpen(ticket, "page:@pages/probe", target)).toBeUndefined();
});

test("every Page document is served sandboxed, so the browser gives it an opaque origin", async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-page-person-"));
  cleanup.push(root);
  await mkdir(join(root, "Pages", "probe"), { recursive: true });
  await writeFile(join(root, "Pages", "probe", "index.html"), "<title>Probe</title>");
  await writeFile(join(root, "Pages", "probe", "other.html"), "<title>Other</title>");
  const handle = createPagesHandler(
    join(root, "Pages"),
    undefined,
    undefined,
    undefined,
    stateFixture(join(root, "state")),
  );
  for (const path of ["/pages/probe/", "/pages/probe/other.html"]) {
    // The person's app frame: only it is served a Page document (ADR 0062 rule 7).
    const response = await asCaller(
      human,
      handle,
    )(new Request(`http://host${path}`, { headers: appFrame }));
    expect(response.status, path).toBe(200);
    const policy = response.headers.get("content-security-policy") ?? "";
    expect(policy, path).toMatch(/(^|;)\s*sandbox\b/);
    expect(policy, path).not.toContain("allow-same-origin");
    expect(policy, path).not.toContain("allow-top-navigation");
    expect(policy, path).not.toContain("allow-popups-to-escape-sandbox");
  }
  // Each document served to the person's frame holds its own load, minted for its address's target.
  const loadOf = async (path: string) =>
    /<meta name="pe-page-load" content="([^"]+)">/.exec(
      await (
        await asCaller(human, handle)(new Request(`http://host${path}`, { headers: appFrame }))
      ).text(),
    )?.[1];
  const [one, two] = [await loadOf("/pages/probe/?target=a"), await loadOf("/pages/probe/")];
  expect(one).toBeTruthy();
  expect(one).not.toBe(two);
  // A load names one Page: another Page's routes refuse it.
  await mkdir(join(root, "Pages", "other"), { recursive: true });
  await writeFile(join(root, "Pages", "other", "index.html"), "<title>Other</title>");
  const elsewhere = await asCaller(
    { kind: "page", page: "page:@pages/probe" },
    handle,
  )(new Request("http://host/pages/other/state"));
  expect(elsewhere.status).toBe(403);
  expect(await elsewhere.json()).toMatchObject({ refusal: { code: "page.use-page-door" } });
});
