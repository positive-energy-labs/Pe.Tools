import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import * as settingFiles from "@pe/host-internal/settings-files";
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
    projectSettingsHomeId: expect.stringMatching(/^[0-9a-f]{64}$/),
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
  expect(JSON.stringify(resolved)).not.toContain(JSON.stringify(root).slice(1, -1));
  await set(firm, root);
  const missing = await (await read(other)).json();
  expect(missing).toMatchObject({
    projectHome: "needs-folder",
    projectSettingsHomeId: null,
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

test.each([null, '{"ribbon":"page:@pages/firm"}'])(
  "a stale Project gear cannot write another home with the same prior bytes (%s)",
  async (prior) => {
    const root = await mkdtemp(join(tmpdir(), "pe-ribbon-write-"));
    const firm = join(root, "Standards", "Pe.Tools");
    vi.stubEnv("PE_TOOLS_PRODUCT_HOME", join(root, "user"));
    vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
    const page = join(firm, "Pages", "firm");
    await mkdir(page, { recursive: true });
    await writeFile(join(page, "index.html"), "<title>Firm</title>");
    await writeFile(join(firm, "pe-home.json"), '{"tier":"firm"}');
    for (const name of ["a", "b"]) {
      const home = join(root, name, "Pe.Tools");
      await mkdir(join(home, "Settings"), { recursive: true });
      await writeFile(join(home, "pe-home.json"), '{"tier":"project"}');
      if (prior) await writeFile(join(home, "Settings", "toolbar.json"), prior);
    }
    const fence = fixtureFence({ openId: "opening" });
    const key = fixtureDocumentKey("project");
    const document = { key, fence, openId: "opening", projectHome: "a" };
    const bridge = detachedBridge({
      list: Effect.sync(() => [
        sessionView({ connected: true, sessionId: "revit", state: { openDocuments: [document] } }),
      ]),
    });
    const journal = journalAt(join(root, "journal.jsonl"), Date.now);
    const server = await serveRoutes(
      callRouteOver(journal).pipe(Layer.provide(testHostInputs)),
      bridge,
    );
    onTestFinished(async () => {
      await server.close();
      await journal.close();
    });
    const headers = {
      ...contextHeaders(),
      "content-type": "application/json",
      "x-pe-bridge-session-id": "revit",
      "x-pe-document-key": encodeURIComponent(key),
      "x-pe-document-fence": encodeURIComponent(JSON.stringify(fence)),
    };
    const post = (endpoint: string, body: unknown) =>
      fetch(`${server.base}/${endpoint}`, { method: "POST", headers, body: JSON.stringify(body) });
    const read = async () => {
      const response = await post("call", { key: "toolbar.ribbon.read", request: {} });
      const data = await response.json();
      return { expectedHomeId: data.projectSettingsHomeId, expectedSha256: data.tiers[1].sha256 };
    };
    const write = async (basis: Awaited<ReturnType<typeof read>>) => {
      const id = randomUUID();
      const admitted = await post("actions", {
        id,
        key: "settings.tiers.write",
        target: { kind: "document", key, fence, session: "revit" },
        input: {
          owner: "toolbar",
          tier: "project",
          path: ["ribbon"],
          value: prior ? null : "page:@pages/firm",
          ...basis,
        },
      });
      expect(admitted.status, await admitted.clone().text()).toBeLessThan(300);
      return journal.wait(id);
    };
    const fromA = await read();
    document.projectHome = "b";
    const settings = join(root, "b", "Pe.Tools", "Settings", "toolbar.json");
    const stale = {
      state: "failed",
      error: expect.stringContaining("Project toolbar settings home changed"),
    };
    expect(await write(fromA)).toMatchObject(stale);
    const fromB = await read();
    expect(fromB.expectedSha256).toBe(fromA.expectedSha256);
    expect(fromB.expectedHomeId).not.toBe(fromA.expectedHomeId);
    expect(await write({ ...fromB, expectedHomeId: undefined })).toMatchObject({ state: "failed" });
    const readSettingTiers = settingFiles.readSettingTiers;
    const bind = vi.spyOn(settingFiles, "readSettingTiers").mockImplementationOnce((...args) => {
      const admitted = readSettingTiers(...args);
      document.projectHome = "a";
      return admitted;
    });
    onTestFinished(() => bind.mockRestore());
    expect(await write(fromB)).toMatchObject({ ...stale, prepared: { state: "ready" } });
    document.projectHome = "b";
    if (prior) expect(await readFile(settings, "utf8")).toBe(prior);
    else await expect(readFile(settings)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await write(fromB)).toMatchObject({ state: "succeeded" });
    expect(JSON.parse(await readFile(settings, "utf8")).ribbon).toBe(
      prior ? undefined : "page:@pages/firm",
    );
  },
);
