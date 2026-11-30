import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { contextHeaders } from "./callers.ts";
import {
  callRouteOver,
  detachedBridge,
  journalAt,
  sessionView,
  testHostInputs,
} from "./effect-test.ts";
import { serveRoutes } from "./real-server.ts";

afterEach(() => vi.unstubAllEnvs());

test("toolbar read projects only eligible Pages in the exact opening's homes", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "pe-ribbon-read-"));
  const firm = join(root, "Shared", "Standards", "Pe.Tools");
  const project = join(root, "Shared", "Project One", "Pe.Tools");
  const user = join(root, "User");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", user);
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  for (const [tier, home] of [
    ["firm", firm],
    ["project", project],
    ["user", user],
  ] as const) {
    await mkdir(join(home, "Settings"), { recursive: true });
    await mkdir(join(home, "Pages", tier), { recursive: true });
    await writeFile(join(home, "Pages", tier, "index.html"), `<title>${tier}</title>`);
    if (tier !== "user") await writeFile(join(home, "pe-home.json"), JSON.stringify({ tier }));
  }
  const set = (home: string, ribbon: unknown) =>
    writeFile(join(home, "Settings", "toolbar.json"), JSON.stringify({ ribbon }));
  const firmPage = "page:@pages/firm";
  const projectPage = "page:@pages/project";
  const userPage = "page:@pages/user";
  await set(firm, projectPage);
  await set(project, projectPage);
  const doc = fixtureDocumentKey("project-one");
  const other = fixtureDocumentKey("project-two");
  const family = fixtureDocumentKey("family");
  const fence = fixtureFence({ openId: "one" });
  const journal = journalAt(join(root, "journal.jsonl"), Date.now);
  const bridge = detachedBridge({
    list: Effect.succeed([
      sessionView({
        sessionId: "own-session",
        connected: true,
        state: {
          openDocuments: [
            { key: doc, openId: "one", fence, projectHome: "Project One" },
            { key: other, openId: "two", isActive: true },
            { key: family, openId: "three", isFamilyDocument: true },
          ],
        },
      }),
      sessionView({
        sessionId: "other-session",
        connected: true,
        state: { openDocuments: [{ key: doc, openId: "elsewhere" }] },
      }),
    ]),
  });
  const server = await serveRoutes(
    callRouteOver(journal).pipe(Layer.provide(testHostInputs)),
    bridge,
  );
  onTestFinished(async () => {
    await server.close();
    await journal.close();
  });
  const read = (key: string | null, request = {}, opening = fence, session = "own-session") =>
    fetch(`${server.base}/call`, {
      method: "POST",
      headers: {
        ...contextHeaders(),
        "content-type": "application/json",
        "x-pe-bridge-session-id": session,
        ...(key && { "x-pe-document-key": encodeURIComponent(key) }),
        ...(key === doc && { "x-pe-document-fence": encodeURIComponent(JSON.stringify(opening)) }),
      },
      body: JSON.stringify({ key: "toolbar.ribbon.read", request }),
    });
  const response = await read(doc, {
    picker: { tier: "project", keys: [firmPage, projectPage, userPage] },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const resolved = await response.json();
  expect(resolved).toEqual({
    projectHome: "ready",
    tiers: [
      { tier: "user", key: null, href: null, refusal: null, sha256: null },
      {
        tier: "project",
        key: projectPage,
        href: "/pages/project/?target=project-one&session=own-session",
        refusal: null,
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      {
        tier: "firm",
        key: projectPage,
        href: null,
        refusal: "The firm ribbon cannot use a Page from the project home.",
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ],
    eligible: [firmPage, projectPage],
  });
  await set(firm, root);
  const missing = await (await read(other)).json();
  expect(missing).toMatchObject({
    projectHome: "needs-folder",
    tiers: expect.arrayContaining([
      { tier: "project", key: null, href: null, refusal: null, sha256: null },
      {
        tier: "firm",
        key: null,
        href: null,
        refusal: "Choose a canonical Page key for the ribbon.",
        sha256: expect.any(String),
      },
    ]),
  });
  expect(JSON.stringify(missing)).not.toContain(JSON.stringify(root).slice(1, -1));
  expect(await (await read(family)).json()).toMatchObject({ projectHome: "no-project" });
  expect(await (await read(null)).json()).toMatchObject({ projectHome: "no-project" });
  expect((await read(doc, {}, fixtureFence({ openId: "retired" }))).status).toBe(409);
  expect((await read(doc, {}, fence, "other-session")).status).toBe(409);
});
