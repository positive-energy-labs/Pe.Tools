import { reveal } from "@pe/host-contracts/credential-read";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { HOST_RUNTIME_SERVICE_QUERY } from "@pe/host-contracts/contracts";
import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import {
  mintBrowserContext,
  mintPageLoad as registeredMintPageLoad,
  OPAQUE_ORIGIN,
  PAGE_LOAD_HEADER,
  PAGE_LOAD_QUERY,
} from "../src/control.ts";
const mintPageLoad = (...args: Parameters<typeof registeredMintPageLoad>) =>
  reveal(registeredMintPageLoad(...args));
import { hostOwnership } from "../src/host-ownership.ts";
import { readRequestIdentity } from "../src/request-identity.ts";
import { serviceHeaders } from "./callers.ts";
import { bootHost } from "./real-server.ts";

vi.mock("../src/pe-revit-launch.ts", async (original) => ({
  ...(await original<typeof import("../src/pe-revit-launch.ts")>()),
  peRevitLauncher: () => ({ cmd: process.execPath, args: [] }),
}));
vi.mock("../src/engine/production.ts", async () => {
  const { Effect } = await import("effect");
  return { openHostEngine: () => Effect.never };
});

const loadOf = (html: string) => /<meta name="pe-page-load" content="([^"]+)">/.exec(html)?.[1];

/**
 * ADR 0062 rule 7 and ADR 0017 D2 ("anonymous loopback is read-only"): only a request the person's
 * browser credential authenticates mints a Page load, and a load is enough to act as the Page.
 * Review 2 finding 1: any loopback process got a load from a plain GET and wrote as the Page.
 * Mutant, run red once (2026-11-30): serving any caller a load fails it (200, not 403).
 */
test("a Page load is minted for the person's app frame and for no one else", async () => {
  const host = await bootHost();
  try {
    const page = `${host.base}/pages/carriage/?target=doc-b`;
    // A loopback process with no credential: no load, and nothing it can append as the Page.
    const anonymous = await fetch(page);
    const anonymousHtml = await anonymous.text();
    expect(anonymous.status).toBe(403);
    expect(loadOf(anonymousHtml)).toBeUndefined();
    // The same request from another site's frame: Chromium sends no SameSite=Strict cookie.
    const crossSite = await fetch(
      `${page}&${HOST_RUNTIME_SERVICE_QUERY}=${hostOwnership.serviceName}`,
      {
        headers: {
          "sec-fetch-site": "cross-site",
          "sec-fetch-dest": "iframe",
          accept: "text/html",
          referer: "https://elsewhere.example/",
        },
      },
    );
    expect(loadOf(await crossSite.text())).toBeUndefined();
    // The app's own frame navigation: the person's cookie, a Referer and the runtime owner.
    const framed = await fetch(
      `${page}&${HOST_RUNTIME_SERVICE_QUERY}=${hostOwnership.serviceName}`,
      {
        headers: {
          cookie: mintBrowserContext({ kind: "local" }).split(";")[0]!,
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "iframe",
          accept: "text/html",
          referer: `${host.base}/page`,
        },
      },
    );
    expect(framed.status).toBe(200);
    const load = loadOf(await framed.text());
    expect(load).toBeDefined();
    // That load is the Page at its own door.
    const appended = await fetch(`${host.base}/pages/carriage/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: OPAQUE_ORIGIN,
        ...serviceHeaders(),
        [PAGE_LOAD_HEADER]: load!,
      },
      body: JSON.stringify({ type: "carriage", n: 1 }),
    });
    expect(appended.status).toBe(201);
    // Its lookups cross from its own paths: the catalogue (on its load's document) and act outcomes.
    const opaque = { origin: OPAQUE_ORIGIN, ...serviceHeaders() };
    for (const path of ["find?query=duct", "actions?id=none"]) {
      const loaded = await fetch(`${host.base}/pages/carriage/${path}`, {
        headers: { ...opaque, [PAGE_LOAD_HEADER]: load! },
      });
      expect([path, loaded.status, typeof (await loaded.json())]).toEqual([path, 200, "object"]);
      const bare = await fetch(`${host.base}/pages/carriage/${path}`, { headers: opaque });
      expect([path, bare.status]).toEqual([path, 403]);
    }
  } finally {
    await host.close();
  }
}, 60_000);

/**
 * A Page frame reaches state-changing doors only under its own Page (ADR 0062 rule 3): its own
 * export is the Pod "Export snapshot" feature; any other write, a host door or another Page's, is
 * refused, whether the frame sends its load as a header (`pe.fetch`) or form-shaped in the query.
 */
test("a Page's load writes only at its own Page's doors, by fetch or by form", async () => {
  const host = await bootHost();
  try {
    const other = join(host.home, "Pages", "other");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "index.html"), "<!doctype html><title>other</title>");
    const runtime = `${HOST_RUNTIME_SERVICE_QUERY}=${hostOwnership.serviceName}`;
    const framed = await fetch(`${host.base}/pages/carriage/?target=doc-b&${runtime}`, {
      headers: {
        cookie: mintBrowserContext({ kind: "local" }).split(";")[0]!,
        "sec-fetch-site": "same-origin",
        "sec-fetch-dest": "iframe",
        accept: "text/html",
        referer: `${host.base}/page`,
      },
    });
    const load = loadOf(await framed.text())!;
    expect(load).toBeDefined();
    const writes: [method: string, path: string][] = [
      ["POST", "/pages/carriage/export"],
      ["POST", "/pe/pages/publish"],
      ["POST", "/host/update"],
      ["PUT", "/pages/other/text"],
      ["POST", "/pages/other/export"],
    ];
    const asFetch = async ([method, path]: [string, string]) =>
      (
        await fetch(`${host.base}${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            origin: OPAQUE_ORIGIN,
            ...serviceHeaders(),
            [PAGE_LOAD_HEADER]: load,
          },
          body: "{}",
        })
      ).status;
    // A form cannot set headers: it names the load and runtime in its action's query.
    const asForm = async ([method, path]: [string, string], withLoad = true) =>
      (
        await fetch(
          `${host.base}${path}?${runtime}${withLoad ? `&${PAGE_LOAD_QUERY}=${load}` : ""}`,
          {
            method,
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              origin: OPAQUE_ORIGIN,
              "sec-fetch-dest": "iframe",
              "sec-fetch-mode": "navigate",
            },
            body: "a=1",
          },
        )
      ).status;
    const results = [];
    for (const write of writes)
      results.push([
        ...write,
        await asFetch(write),
        await asForm(write),
        await asForm(write, false),
      ]);
    const [own, ...elsewhere] = results;
    // Its own export answers as the Page: by fetch it exports; by form, holding the load, it is
    // admitted as the Page but a form body is not an export request; without the load, refused.
    expect(own!.slice(2)).toEqual([200, 400, 403]);
    for (const row of elsewhere) expect(row.slice(2), String(row[1])).toEqual([403, 403, 403]);
  } finally {
    await host.close();
  }
}, 60_000);

/**
 * Review 3 finding 2: cookies ignore ports and SameSite compares sites, so a page on another
 * 127.0.0.1 port sends the person's cookie with its frames and top-level links (Chromium rows in
 * review-3-repros/nav.out.json: `same-site`, cookie present, 200). Only the app's own origin mints,
 * and no top-level link runs a Page file outside the app.
 */
test("a page on another local port mints no load and cannot run a Page file outside the app", async () => {
  const host = await bootHost();
  try {
    const dir = join(host.home, "Pages", "twofile");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>one</title>");
    writeFileSync(join(dir, "second.html"), "<!doctype html><title>two</title>");
    const person = {
      cookie: mintBrowserContext({ kind: "local" }).split(";")[0]!,
      "sec-fetch-site": "same-site",
      accept: "text/html",
      referer: "http://127.0.0.1:1/",
    };
    const runtime = `${HOST_RUNTIME_SERVICE_QUERY}=${hostOwnership.serviceName}`;
    const framed = await fetch(`${host.base}/pages/twofile/?target=doc-x&${runtime}`, {
      headers: { ...person, "sec-fetch-dest": "iframe" },
    });
    expect(loadOf(await framed.text())).toBeUndefined();
    const top = await fetch(`${host.base}/pages/twofile/second.html?target=doc-x&${runtime}`, {
      headers: { ...person, "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
      redirect: "manual",
    });
    expect([top.status, new URL(top.headers.get("location") ?? "", host.base).pathname]).toEqual([
      302,
      "/page",
    ]);
  } finally {
    await host.close();
  }
}, 60_000);

const identityOptions = {
  port: () => 5181,
  frontendOrigin: undefined,
  share: {
    read: async () => {
      throw Error("no share in this test");
    },
    observe: () => {},
  },
};
const fromPage = (page: string, extra: Record<string, string> = {}) => ({
  host: "127.0.0.1:5181",
  origin: OPAQUE_ORIGIN,
  "sec-fetch-site": "cross-site",
  ...serviceHeaders(),
  [PAGE_LOAD_HEADER]: mintPageLoad(page, fixtureDocumentKey("doc-a")),
  ...extra,
});

/**
 * ADR 0062 rule 3: a load names its Page only on that Page's own paths. Review 2 findings 2 and 3:
 * a Page's load read document B through `/call` and kept `/pe/resources` open past its expiry.
 * Both close here, at the identity layer, before any route. Mutant, run red once (2026-11-30):
 * honouring a load on any path admits each path below as the Page.
 */
test.each([
  ["POST", "/call"],
  ["GET", "/pe/resources?connection=page"],
  ["GET", "/actions?id=x"],
  ["GET", "/pe/capabilities?query=x"],
  ["GET", "/pages/other/state"],
  ["GET", "/pages/probe-not/state"],
])("a Page's load is refused at %s %s", async (method, path) => {
  const identity = await readRequestIdentity(
    fromPage("page:@pages/probe", {
      "x-pe-document-key": encodeURIComponent(fixtureDocumentKey("doc-b")),
    }),
    path,
    identityOptions,
    method,
  );
  expect(identity).toMatchObject({ refusal: { code: "page.use-page-door" } });
});

test("a Page's load rides its query on its own stream and is refused on another", async () => {
  const load = mintPageLoad("page:@pages/probe", null);
  const opaque = {
    host: "127.0.0.1:5181",
    origin: OPAQUE_ORIGIN,
    "sec-fetch-site": "cross-site",
    accept: "text/event-stream",
  };
  const query = `${PAGE_LOAD_QUERY}=${load}&${HOST_RUNTIME_SERVICE_QUERY}=${hostOwnership.serviceName}`;
  expect(
    await readRequestIdentity(opaque, `/pages/probe/events?${query}`, identityOptions),
  ).toMatchObject({ caller: { kind: "page", page: "page:@pages/probe" } });
  expect(
    await readRequestIdentity(opaque, `/pe/resources?connection=page&${query}`, identityOptions),
  ).toMatchObject({ refusal: { code: "page.use-page-door" } });
});

test.each([
  ["page:@pages/probe", "/pages/probe/call"],
  ["page:@pages/probe", "/pages/probe/find"],
  ["page:@pages/probe", "/pages/probe/actions"],
  ["page:@kit/pages/tour", "/pages/kit--tour/act"],
])("the load of %s is the Page at its own door %s", async (page, path) => {
  const identity = await readRequestIdentity(fromPage(page), path, identityOptions, "POST");
  expect(identity).toMatchObject({ caller: { kind: "page", page } });
});
