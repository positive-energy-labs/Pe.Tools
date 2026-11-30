import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import { resolveDocumentAct } from "@pe/agent-contracts";
import { HOST_CONTRACT_VERSION } from "@pe/host-contracts/contracts";
import { sha256Hex } from "@pe/host-contracts/kinds";
import { BridgeError } from "@pe/host-internal/bridge";
import { settingOwners } from "@pe/mcps/product-contracts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { readRibbonTier } from "../src/ribbon-settings.ts";
import * as projectHomeAction from "../src/project-home-action.ts";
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
import { markDispatched, recordNativeTerminal, validateDispatch } from "../src/action-dispatch.ts";

afterEach(() => vi.unstubAllEnvs());

const { bindProjectFolder, ensureProjectMarker } = projectHomeAction;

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

function projectTarget() {
  const key = fixtureDocumentKey("fixture/toolbar");
  const fence = fixtureFence({ openId: "opening" });
  const session = sessionView({
    ...hostOwnership,
    connected: true,
    sessionId: "toolbar",
    processId: 42,
    processStartUtcUnixMs: 1000,
    state: { openDocuments: [{ openId: "opening", key, fence }] },
  });
  return { target: { kind: "document" as const, key, fence }, session };
}

const projectCatalog = {
  hostContractVersion: HOST_CONTRACT_VERSION,
  keys: ["project.home.set"],
};

test.each([
  ["close", "after admission"],
  ["rekey", "after admission"],
  ["close", "after the final host roster read"],
  ["rekey", "after the final host roster read"],
] as const)("project home leaves no marker on %s %s", async (change, moment) => {
  const f = await fixture();
  const { target, session } = projectTarget();
  const hostRoster = session.state!.openDocuments;
  let nativeRoster = hostRoster;
  const changeDocument = () => {
    nativeRoster =
      change === "close"
        ? []
        : hostRoster.map((row) => ({
            ...row,
            key: fixtureDocumentKey("fixture/renamed"),
            fence: { ...target.fence, keyEpoch: 1 },
          }));
  };
  if (moment === "after admission") {
    const bindCommands = ActionJournal.prototype.bindCommands;
    const binding = vi
      .spyOn(ActionJournal.prototype, "bindCommands")
      .mockImplementation(function (this: ActionJournal, environment) {
        bindCommands.call(this, {
          ...environment,
          resolve: (key) => {
            const executor = environment.resolve(key);
            return {
              ...executor,
              bind: async (ctx) => {
                const binding = await executor.bind(ctx);
                return {
                  ...binding,
                  prepare: () => {
                    changeDocument();
                    return binding.prepare!();
                  },
                };
              },
            };
          },
        });
      });
    onTestFinished(() => binding.mockRestore());
  }
  const ensure = vi.spyOn(projectHomeAction, "ensureProjectMarker");
  onTestFinished(() => ensure.mockRestore());
  const native = vi.fn();
  const bridge = detachedBridge({
    list: Effect.succeed([session]),
    invoke: (op, input, act, _session, _document, id) =>
      Effect.gen(function* () {
        const answer = { session: "toolbar", document: null };
        if (op === "host.ops.catalog") return { value: projectCatalog, target: answer };
        expect(op).toBe("project.home.set");
        expect(input).toEqual({ path: f.pointer });
        expect(act).toEqual({ key: target.key, fence: target.fence });
        expect(yield* Effect.promise(() => validateDispatch(id!))).toBeNull();
        // The fixture's host still sees the original row, including at the last bridge check.
        expect(resolveDocumentAct(act!, hostRoster).kind).toBe("resolved");
        if (moment === "after the final host roster read") changeDocument();
        native();
        const resolution = resolveDocumentAct(act!, nativeRoster);
        expect(resolution.kind).toBe("document-closed");
        yield* Effect.promise(() => markDispatched(id!, "bridge"));
        yield* Effect.promise(() => recordNativeTerminal(id!, { kind: "none" }));
        return yield* new BridgeError("Native exact document fence refused the act.", 409, {
          dispatched: true,
        });
      }),
  });
  await withActions(
    f.root,
    async (act) => {
      const receipt = await act("project.home.set", { path: f.project }, target);
      expect(receipt).toMatchObject({
        state: "failed",
        prepared: { state: "ready" },
        steps: [
          {
            kind: "native",
            state: "failed",
            error: "Native exact document fence refused the act.",
            transport: "bridge",
            touched: { kind: "none" },
          },
        ],
      });
    },
    bridge,
  );
  expect(native).toHaveBeenCalledOnce();
  expect(ensure).not.toHaveBeenCalled();
  expect(await readdir(f.project)).toEqual([]);
});

test("a conflicting marker refuses before native dispatch and keeps its bytes", async () => {
  const f = await fixture();
  const { session, target } = projectTarget();
  const home = join(f.project, "Pe.Tools");
  await mkdir(home);
  const marker = join(home, "pe-home.json");
  const prior = '\uFEFF{ "tier": "firm" }\n';
  await writeFile(marker, prior);
  const invoke = vi.fn((op: string) =>
    Effect.succeed({
      value: op === "host.ops.catalog" ? projectCatalog : { path: f.pointer, changed: true },
      target: { session: "toolbar", document: null },
    }),
  );
  await withActions(
    f.root,
    async (act) => {
      expect(await act("project.home.set", { path: f.project }, target)).toMatchObject({
        state: "failed",
        error: expect.stringContaining("It was kept"),
        notDispatched: true,
        steps: [],
      });
    },
    detachedBridge({ list: Effect.succeed([session]), invoke }),
  );
  expect(invoke.mock.calls.map(([op]) => op)).toEqual(["host.ops.catalog"]);
  expect(await readFile(marker, "utf8")).toBe(prior);
});

test("pointer success survives marker failure, and retry completes the marker even after close", async () => {
  const f = await fixture();
  const { session, target } = projectTarget();
  const home = join(f.project, "Pe.Tools");
  const marker = join(home, "pe-home.json");
  const moved = join(f.shared, "moved");
  let pointer: string | undefined;
  let calls = 0;
  let roster = [session];
  const bridge = detachedBridge({
    list: Effect.sync(() => roster),
    invoke: (op, input, act, _session, _document, id) =>
      Effect.gen(function* () {
        const answer = { session: "toolbar", document: null };
        if (op === "host.ops.catalog") return { value: projectCatalog, target: answer };
        expect(op).toBe("project.home.set");
        expect(act).toEqual({ key: target.key, fence: target.fence });
        expect(input).toEqual({ path: f.pointer });
        expect(yield* Effect.promise(() => validateDispatch(id!))).toBeNull();
        yield* Effect.promise(() => markDispatched(id!, "bridge"));
        const changed = pointer !== f.pointer;
        pointer = f.pointer;
        yield* Effect.promise(() =>
          recordNativeTerminal(
            id!,
            changed
              ? {
                  kind: "wrote",
                  transactions: ["set project home"],
                  added: 0,
                  modified: 1,
                  deleted: 0,
                }
              : { kind: "none" },
          ),
        );
        if (++calls <= 2) yield* Effect.promise(() => rename(f.project, moved));
        else roster = [{ ...session, state: { ...session.state!, openDocuments: [] } }];
        return { value: { path: pointer, changed }, target: answer };
      }),
  });
  await withActions(
    f.root,
    async (act) => {
      const assign = () => act("project.home.set", { path: f.project }, target);
      for (const changed of [true, false]) {
        expect(await assign()).toMatchObject({
          state: "incomplete",
          effects: expect.arrayContaining([{ kind: "file", path: marker }]),
          steps: [
            {
              kind: "native",
              state: "succeeded",
              result: { path: f.pointer, changed },
              touched: { kind: changed ? "wrote" : "none" },
            },
            { kind: "file", state: "failed", input: { path: marker } },
          ],
        });
        expect(pointer).toBe(f.pointer);
        await rename(moved, f.project);
        expect(await readdir(f.project)).toEqual([]);
        await contentRootsReady(pointer);
        expect(contentHomes(pointer).some((home) => home.tier === "project")).toBe(false);
      }
      for (const outcome of ["created", "already-present"]) {
        roster = [session];
        expect(await assign()).toMatchObject({
          state: "succeeded",
          result: { path: f.pointer, changed: false },
          steps: [
            { kind: "native", state: "succeeded", result: { path: f.pointer, changed: false } },
            { kind: "file", state: "succeeded", result: { path: marker, outcome } },
          ],
        });
        expect(await readFile(marker, "utf8")).toBe('{"tier":"project"}\n');
      }
    },
    bridge,
  );
  expect(calls).toBe(4);
  expect(contentHomes(f.pointer)).toContainEqual({ tier: "project", root: home });
});
