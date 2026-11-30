import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { sha256Hex } from "@pe/host-contracts/kinds";
import { homesConfigPath, useHomesConfig } from "@pe/host-contracts/product-paths";
import { BridgeError } from "@pe/host-internal/bridge";
import { settingOwners } from "@pe/mcps/product-contracts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { readRibbonTier } from "../src/ribbon-settings.ts";
import { bindProjectFolder, ensureProjectMarker } from "../src/project-home-action.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { contentHomes, contentRootsReady } from "../src/content-roots.ts";
import { contextHeaders } from "./callers.ts";
import {
  callRouteOver,
  detachedBridge,
  journalAt,
  sessionView,
  testHostInputs,
} from "./effect-test.ts";
import { serveRoutes } from "./real-server.ts";
import { sdkSessions } from "./native-receipt-fixture.ts";
import { SdkDriver } from "../src/sdk-session.ts";
import { ActionJournal } from "../src/action-journal.ts";

afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pe-toolbar-"));
  const shared = join(root, "shared");
  const firm = join(shared, "Standards", "Pe.Tools");
  const user = join(root, "user");
  const project = join(shared, "Projects", "Test");
  await Promise.all([firm, user, project].map((dir) => mkdir(dir, { recursive: true })));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", user);
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  return { root, shared, firm, user, project, pointer: "Projects/Test" };
}

async function withActions(
  root: string,
  run: (act: (key: string, input: unknown, target?: unknown) => Promise<unknown>) => Promise<void>,
  bridge = detachedBridge(),
) {
  const journal = journalAt(join(root, "journal.jsonl"), Date.now);
  const server = await serveRoutes(
    callRouteOver(journal, undefined, { sdk: sdkSessions }).pipe(Layer.provide(testHostInputs)),
    bridge,
    Layer.succeed(SdkDriver, (args) => Effect.promise(() => sdkSessions(args))),
  );
  try {
    await run(async (key, input, target = { kind: "host" }) => {
      const id = randomUUID();
      const headers = { "content-type": "application/json", ...contextHeaders() };
      const response = await fetch(`${server.base}/actions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id, key, input, target }),
      });
      expect(response.status, await response.clone().text()).toBeLessThan(300);
      return journal.wait(id);
    });
  } finally {
    await server.close();
    await journal.close();
  }
}

test("the ribbon reads each tier alone, refuses invisible or missing Pages, and keeps a withdrawn choice", async () => {
  const toolbar = settingOwners.toolbar!;
  expect(toolbar.at(["ribbon"])?.name).toBe("toolbar.ribbon");
  expect(toolbar.accepts(["ribbon"], "page:@pages/firm", "firm")).toBe(true);
  expect(toolbar.accepts(["ribbon"], "firm", "firm")).toBe(false);

  const f = await fixture();
  await ensureProjectMarker(await bindProjectFolder(f.project));
  const projectHome = join(f.project, "Pe.Tools");
  for (const [name, home] of Object.entries({ firm: f.firm, project: projectHome, user: f.user })) {
    const page = join(home, "Pages", name);
    await mkdir(page, { recursive: true });
    await writeFile(join(page, "index.html"), `<title>${name}</title>`);
  }
  const settings = join(f.firm, "Settings", "toolbar.json");
  await withActions(f.root, async (act) => {
    const write = (name: string | null, expectedSha256: string | null) =>
      act("settings.tiers.write", {
        owner: "toolbar",
        tier: "firm",
        path: ["ribbon"],
        expectedSha256,
        value: name ? `page:@pages/${name}` : null,
      });
    expect(await write("firm", null)).toMatchObject({ state: "succeeded" });
    const prior = await readFile(settings);
    for (const name of ["user", "missing"]) {
      expect(await write(name, sha256Hex(prior))).toMatchObject({ state: "failed" });
      expect(await readFile(settings)).toEqual(prior);
    }

    expect(await readRibbonTier("firm", f.pointer)).toMatchObject({
      page: { title: "firm" },
      refusal: null,
    });
    expect(await readRibbonTier("project", f.pointer)).toMatchObject({
      page: null,
      key: null,
      refusal: null,
    });
    expect(await readRibbonTier("user", f.pointer)).toMatchObject({
      page: null,
      key: null,
      refusal: null,
    });
    for (const [tier, home, name] of [
      ["firm", f.firm, "project"],
      ["project", projectHome, "user"],
      ["user", f.user, "project"],
    ] as const) {
      const dir = join(home, "Settings");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "toolbar.json"), JSON.stringify({ ribbon: `page:@pages/${name}` }));
      const read = await readRibbonTier(tier, f.pointer);
      if (tier === "user")
        expect(read).toMatchObject({ page: { title: "project" }, refusal: null });
      else
        expect(read).toMatchObject({ page: null, refusal: expect.stringContaining("cannot use") });
    }

    await writeFile(settings, prior);
    await rename(
      join(f.firm, "Pages", "firm", "index.html"),
      join(f.firm, "Pages", "firm", "old.html"),
    );
    expect(await readRibbonTier("firm", f.pointer)).toMatchObject({
      key: "page:@pages/firm",
      page: null,
      refusal: expect.stringContaining("missing"),
    });
    expect(await readFile(settings)).toEqual(prior);
    expect(await write(null, sha256Hex(prior))).toMatchObject({ state: "succeeded" });
    expect(await readRibbonTier("firm", f.pointer)).toMatchObject({
      key: null,
      page: null,
      refusal: null,
    });
  });
});

test("project home checks real containment and keeps valid or conflicting markers", async () => {
  const f = await fixture();
  const outside = join(f.root, "outside");
  await mkdir(outside);
  await symlink(outside, join(f.shared, "linked"), "junction");
  await expect(bindProjectFolder(outside)).rejects.toThrow("under the shared drive root");
  await expect(bindProjectFolder("linked")).rejects.toThrow("under the shared drive root");
  const folder = await bindProjectFolder(f.project);
  expect(folder.pointer).toBe(f.pointer);
  const home = join(f.project, "Pe.Tools");
  await symlink(outside, home, "junction");
  await expect(ensureProjectMarker(folder)).rejects.toThrow("must be a directory inside");
  await expect(readFile(join(outside, "pe-home.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await rename(home, join(f.project, "linked-home"));
  await mkdir(home);
  const marker = join(home, "pe-home.json");
  await writeFile(marker, '{"tier":"firm"}');
  await expect(ensureProjectMarker(folder)).rejects.toThrow("It was kept");
  expect(await readFile(marker, "utf8")).toBe('{"tier":"firm"}');
  const authored = '\uFEFF{ "tier": "project" }\n';
  await writeFile(marker, authored);
  expect(await ensureProjectMarker(folder)).toEqual({ path: marker, outcome: "already-present" });
  expect(await readFile(marker, "utf8")).toBe(authored);
});

test.each(["reopen", "close", "rekey", "other attachment", "ambiguous key"] as const)(
  "project home refuses %s after preparation, before creating the marker directory",
  async (change) => {
    const f = await fixture();
    const key = fixtureDocumentKey("fixture/toolbar");
    const document = { key, openId: "opening", fence: fixtureFence({ openId: "opening" }) };
    const session = sessionView({
      ...hostOwnership,
      connected: true,
      sessionId: "toolbar",
      processId: 42,
      processStartUtcUnixMs: 1000,
      state: { openDocuments: [document] },
    });
    const row = session.state!.openDocuments[0]!;
    const reopened = { ...row, openId: "reopened", fence: fixtureFence({ openId: "reopened" }) };
    const rekeyed = {
      ...row,
      key: fixtureDocumentKey("fixture/renamed"),
      fence: { ...document.fence, keyEpoch: 1 },
    };
    const changedRoster = {
      reopen: [reopened],
      close: [],
      rekey: [rekeyed],
      "other attachment": [],
      "ambiguous key": [row, reopened],
    }[change];
    let roster = [session];
    const bindCommands = ActionJournal.prototype.bindCommands;
    const binding = vi
      .spyOn(ActionJournal.prototype, "bindCommands")
      .mockImplementation(function (this: ActionJournal, environment) {
        bindCommands.call(this, {
          ...environment,
          probe: async (dependency, moment, pass) => {
            const current = await environment.probe(dependency, moment, pass);
            if (moment === "prepared" && dependency.kind === "incarnation") {
              roster = [{ ...session, state: { ...session.state!, openDocuments: changedRoster } }];
              if (change === "other attachment")
                roster.push({ ...session, sessionId: "other-toolbar" });
            }
            return current;
          },
        });
      });
    onTestFinished(() => binding.mockRestore());
    const invoke = vi.fn((op: string) =>
      Effect.succeed({
        value:
          op === "host.ops.catalog"
            ? { operations: hostOpCatalog.filter((entry) => entry.key === "project.home.set") }
            : { path: f.pointer, changed: true },
        target: { session: "toolbar", document: null },
      }),
    );
    const bridge = detachedBridge({ list: Effect.sync(() => roster), invoke });

    await withActions(
      f.root,
      async (act) => {
        expect(
          await act(
            "project.home.set",
            { path: f.project },
            { kind: "document", key, fence: document.fence },
          ),
        ).toMatchObject({
          state: "failed",
          prepared: { state: "ready" },
          steps: [{ kind: "file", state: "failed", notDispatched: true }],
        });
      },
      bridge,
    );
    expect(invoke.mock.calls.map(([op]) => op)).toEqual(["host.ops.catalog"]);
    expect(await readdir(f.project)).toEqual([]);
  },
);

test("a failed native write leaves a separate successful marker step, and retry reuses it", async () => {
  const f = await fixture();
  const previousConfig = homesConfigPath();
  const config = join(f.root, "homes.json");
  const prior = JSON.stringify({ firm: f.firm, user: f.user });
  await writeFile(config, prior);
  useHomesConfig(config);
  onTestFinished(() => useHomesConfig(previousConfig));
  await contentRootsReady(f.pointer);
  expect(contentHomes(f.pointer).some((home) => home.tier === "project")).toBe(false);
  const openId = "opening";
  const key = fixtureDocumentKey("fixture/toolbar");
  const fence = fixtureFence({ openId });
  const session = sessionView({
    ...hostOwnership,
    connected: true,
    sessionId: "toolbar",
    processId: 42,
    processStartUtcUnixMs: 1000,
    state: { openDocuments: [{ openId, key, fence }] },
  });
  const marker = join(f.project, "Pe.Tools", "pe-home.json");
  const calls: string[] = [];
  const bridge = detachedBridge({
    list: Effect.succeed([session]),
    invoke: (op, input, act) =>
      Effect.gen(function* () {
        calls.push(op);
        const target = { session: "toolbar", document: null };
        if (op === "host.ops.catalog")
          return {
            value: { operations: hostOpCatalog.filter((row) => row.key === "project.home.set") },
            target,
          };
        expect(op).toBe("project.home.set");
        expect(act).toEqual({ key, fence });
        expect(input).toEqual({ path: f.pointer });
        expect(yield* Effect.promise(() => readFile(marker, "utf8"))).toBe('{"tier":"project"}\n');
        if (calls.filter((call) => call === op).length === 1)
          return yield* Effect.fail(
            new BridgeError("Project Information is read-only.", 409, { dispatched: true }),
          );
        return { value: { path: f.pointer, changed: true }, target };
      }),
  });
  await withActions(
    f.root,
    async (act) => {
      const assign = () =>
        act("project.home.set", { path: f.project }, { kind: "document", key, fence });
      expect(await assign()).toMatchObject({
        state: "incomplete",
        steps: [
          { kind: "file", state: "succeeded", result: { path: marker, outcome: "created" } },
          { kind: "native", state: "failed" },
        ],
      });
      expect(await assign()).toMatchObject({
        state: "succeeded",
        result: { path: f.pointer, changed: true },
        steps: [
          {
            kind: "file",
            state: "succeeded",
            result: { path: marker, outcome: "already-present" },
          },
          { kind: "native", state: "succeeded" },
        ],
      });
    },
    bridge,
  );
  expect(calls).toEqual(["host.ops.catalog", "project.home.set", "project.home.set"]);
  expect(await readFile(config, "utf8")).toBe(prior);
  expect(contentHomes(f.pointer)).toContainEqual({
    tier: "project",
    root: join(f.project, "Pe.Tools"),
  });
});
