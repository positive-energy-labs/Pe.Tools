import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vite-plus/test";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { callerOf, mintBrowserContext } from "../src/control.ts";
import { createPagesHandler } from "../src/pages-route.ts";
import { readRequestIdentity, type IdentityOptions } from "../src/request-identity.ts";
import { serviceHeaders } from "./callers.ts";

/*
 * ADR 0062 security rule: a Page request can never be the person. Pages shared the app's origin, so
 * a Page's fetch with `referrer: "/"` (or `parent.fetch`) carried the person's cookie and was minted
 * human (muse spike S1). With held acts as the only remaining gate, that would let a Page release
 * one. The fix is origin isolation, at two levels:
 * - the host serves every Page document sandboxed (an opaque origin), so the browser sends no
 *   cookie and the Page cannot script the app;
 * - the host never mints the person from an opaque-origin request, whatever it carries.
 * Mutant, run red once (2026-11-30, before the fix): both tests below failed; the opaque request
 * with Referer `/` was minted `human`, and the Page document carried no sandbox.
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

test("a request from an opaque origin is never the person, whatever Referer or cookie it carries", async () => {
  for (const referer of [`${base}/`, `${base}/pea`, undefined]) {
    const minted = callerOf({ kind: "local" }, sandboxed(referer));
    expect(minted, referer).toEqual({ caller: { kind: "anonymous" } });
  }
  // The Page's own requests still name the Page, from its path (ADR 0017 D11).
  expect(callerOf({ kind: "local" }, sandboxed(`${base}/pages/probe/?target=k`))).toEqual({
    caller: { kind: "page", page: "page:@pages/probe" },
  });
  const admitted = await readRequestIdentity(
    sandboxed(`${base}/pages/probe/`),
    "/pages/probe/state",
    options,
  );
  expect(admitted).toMatchObject({ caller: { kind: "page", page: "page:@pages/probe" } });
  // An opaque origin that is not one of this host's Pages is another site's sandbox: refused.
  const foreign = await readRequestIdentity(
    { ...sandboxed(), referer: "https://example.com/pages/probe/" },
    "/pages/probe/state",
    options,
  );
  expect(foreign).toMatchObject({ refusal: { code: "identity.origin" } });
});

const cleanup: string[] = [];
afterAll(async () => {
  for (const dir of cleanup) await rm(dir, { recursive: true, force: true });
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
    const response = await handle(
      new Request(`http://host${path}`, { headers: { "sec-fetch-dest": "iframe" } }),
    );
    expect(response.status, path).toBe(200);
    const policy = response.headers.get("content-security-policy") ?? "";
    expect(policy, path).toMatch(/(^|;)\s*sandbox\b/);
    expect(policy, path).not.toContain("allow-same-origin");
    expect(policy, path).not.toContain("allow-top-navigation");
    expect(policy, path).not.toContain("allow-popups-to-escape-sandbox");
    // A cross-origin request keeps its full Referer, so the host can still name the Page.
    expect(response.headers.get("referrer-policy"), path).toBe("no-referrer-when-downgrade");
  }
});
