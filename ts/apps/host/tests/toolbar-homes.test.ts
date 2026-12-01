import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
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

const { bindProjectFolder } = projectHomeAction;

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
  run: (
    act: (key: string, input: unknown, target?: unknown) => Promise<unknown>,
    base: string,
  ) => Promise<void>,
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
    }, server.base);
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

test("project home binding checks real containment and writes nothing", async () => {
  const f = await fixture();
  const outside = join(f.root, "outside");
  await mkdir(outside);
  await symlink(outside, join(f.shared, "linked"), "junction");
  await expect(bindProjectFolder(outside)).rejects.toThrow("under the shared drive root");
  await expect(bindProjectFolder("linked")).rejects.toThrow("under the shared drive root");
  expect(await bindProjectFolder(f.project)).toEqual({ pointer: f.pointer });
  expect(await bindProjectFolder(f.pointer)).toEqual({ pointer: f.pointer });
  expect(await readdir(f.project)).toEqual([]);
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
] as const)(
  "a refused pointer write on %s %s leaves the project folder untouched",
  async (change, moment) => {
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
    expect(await readdir(f.project)).toEqual([]);
  },
);

test("the pointer alone binds the project home: the act writes no file and ignores a stray marker", async () => {
  const f = await fixture();
  const { session, target } = projectTarget();
  const home = join(f.project, "Pe.Tools");
  // A folder from before ADR 0064 may still hold a marker of any tier: it is left alone and unread.
  await mkdir(home);
  const stray = join(home, "pe-home.json");
  const prior = '{ "tier": "firm" }\n';
  await writeFile(stray, prior);
  const invoke = vi.fn(
    (
      op: string,
      input: unknown,
      _act: unknown,
      _session: unknown,
      _document: unknown,
      id?: string,
    ) =>
      Effect.gen(function* () {
        const answer = { session: "toolbar", document: null };
        if (op === "host.ops.catalog") return { value: projectCatalog, target: answer };
        expect(op).toBe("project.home.set");
        expect(input).toEqual({ path: f.pointer });
        expect(yield* Effect.promise(() => validateDispatch(id!))).toBeNull();
        yield* Effect.promise(() => markDispatched(id!, "bridge"));
        yield* Effect.promise(() =>
          recordNativeTerminal(id!, {
            kind: "wrote",
            transactions: ["set project home"],
            added: 0,
            modified: 1,
            deleted: 0,
          }),
        );
        return { value: { path: f.pointer, changed: true }, target: answer };
      }),
  );
  await withActions(
    f.root,
    async (act) => {
      expect(await act("project.home.set", { path: f.project }, target)).toMatchObject({
        state: "succeeded",
        result: { path: f.pointer, changed: true },
        steps: [{ kind: "native", state: "succeeded", touched: { kind: "wrote" } }],
      });
    },
    detachedBridge({ list: Effect.succeed([session]), invoke }),
  );
  expect(invoke.mock.calls.map(([op]) => op)).toEqual(["host.ops.catalog", "project.home.set"]);
  expect(await readdir(home)).toEqual(["pe-home.json"]);
  expect(await readFile(stray, "utf8")).toBe(prior);
  await contentRootsReady(f.pointer);
  expect(contentHomes(f.pointer)).toContainEqual({ tier: "project", root: home });
});

test("a pointer naming no existing project folder stays unbound", async () => {
  await fixture();
  await contentRootsReady("Projects/Missing");
  expect(contentHomes("Projects/Missing").some((home) => home.tier === "project")).toBe(false);
  await contentRootsReady("../Test");
  expect(contentHomes("../Test").some((home) => home.tier === "project")).toBe(false);
});

test("a pointer to an existing folder without a marker binds", async () => {
  const f = await fixture();
  await contentRootsReady(f.pointer);
  expect(contentHomes(f.pointer)).toContainEqual({
    tier: "project",
    root: join(f.project, "Pe.Tools"),
  });
});

// D1: a lexical pointer check plus `stat` follows the link, so this bound a home outside the root.
test("a pointer through a junction stays unbound", async () => {
  const f = await fixture();
  const outside = join(f.root, "outside");
  await mkdir(join(outside, "One"), { recursive: true });
  await symlink(outside, join(f.shared, "linked"), "junction");
  const paths = await import("@pe/host-contracts/product-paths");
  expect(paths.projectHome("linked/One")).toBeNull();
  expect(await paths.resolveProjectHome("linked/One", f.firm)).toBeNull();
  expect(
    (await paths.resolveHomes(["linked/One"]))
      .get("linked/One")!
      .some((home) => home.tier === "project"),
  ).toBe(false);
  await contentRootsReady("linked/One");
  expect(contentHomes("linked/One").some((home) => home.tier === "project")).toBe(false);
});

// D6: checking only the project folder let a `Pe.Tools` junction send every project write outside.
test("a project whose Pe.Tools folder is a junction stays unbound", async () => {
  const f = await fixture();
  const outside = join(f.root, "outside");
  await mkdir(outside);
  await symlink(outside, join(f.project, "Pe.Tools"), "junction");
  const paths = await import("@pe/host-contracts/product-paths");
  expect(paths.projectHome(f.pointer)).toBeNull();
  expect(await paths.resolveProjectHome(f.pointer, f.firm)).toBeNull();
  expect(
    (await paths.resolveHomes([f.pointer])).get(f.pointer)!.some((home) => home.tier === "project"),
  ).toBe(false);
});

// D8/D9: the one rule (acceptProjectHome) answers every read form and the picker alike. A missing
// child binds; an entry the first write could not use, or the firm home itself, never does.
test.each([
  ["no Pe.Tools folder yet (control)", async () => {}, null],
  [
    "Pe.Tools is a file",
    async (f: Awaited<ReturnType<typeof fixture>>) => writeFile(join(f.project, "Pe.Tools"), ""),
    "a file",
  ],
  [
    "Pe.Tools is a dangling junction",
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      const gone = join(f.root, "gone");
      await mkdir(gone);
      await symlink(gone, join(f.project, "Pe.Tools"), "junction");
      await rm(gone, { recursive: true });
    },
    "a link",
  ],
] as const)("a project where %s: reads and the picker agree", async (_name, arrange, refusal) => {
  const f = await fixture();
  await arrange(f);
  const paths = await import("@pe/host-contracts/product-paths");
  const home = refusal ? null : join(f.project, "Pe.Tools");
  expect(paths.projectHome(f.pointer)).toBe(home);
  expect(await paths.resolveProjectHome(f.pointer, f.firm)).toBe(home);
  expect(
    (await paths.resolveHomes([f.pointer])).get(f.pointer)!.find((h) => h.tier === "project")
      ?.root ?? null,
  ).toBe(home);
  if (refusal) await expect(bindProjectFolder(f.project)).rejects.toThrow(refusal);
  else expect(await bindProjectFolder(f.project)).toEqual({ pointer: f.pointer });
});

test("a pointer whose Pe.Tools folder is the firm home is no project home", async () => {
  const f = await fixture();
  const paths = await import("@pe/host-contracts/product-paths");
  expect(paths.projectHome("Standards")).toBeNull();
  expect(await paths.resolveProjectHome("Standards", f.firm)).toBeNull();
  expect(
    (await paths.resolveHomes(["Standards"])).get("Standards")!.map((home) => home.root),
  ).toEqual([f.user, f.firm]);
  await expect(bindProjectFolder(join(f.shared, "Standards"))).rejects.toThrow("is the firm home");
});

test.each([
  ["Pe.Tools is a file", (f: Awaited<ReturnType<typeof fixture>>) => f.project, "a file"],
  [
    "it names the firm home",
    (f: Awaited<ReturnType<typeof fixture>>) => join(f.shared, "Standards"),
    "is the firm home",
  ],
] as const)(
  "a selection refused because %s never reaches the pointer write",
  async (_name, select, text) => {
    const f = await fixture();
    await writeFile(join(f.project, "Pe.Tools"), "");
    const { session, target } = projectTarget();
    const invoke = vi.fn((op: string) =>
      Effect.succeed({
        value: op === "host.ops.catalog" ? projectCatalog : null,
        target: { session: "toolbar", document: null },
      }),
    );
    await withActions(
      f.root,
      async (act) => {
        expect(await act("project.home.set", { path: select(f) }, target)).toMatchObject({
          state: "failed",
          error: expect.stringContaining(text),
        });
      },
      detachedBridge({ list: Effect.succeed([session]), invoke }),
    );
    expect(invoke.mock.calls.map(([op]) => op)).not.toContain("project.home.set");
  },
);

// D7: the settings identity comes from the accepted project folder, so a fresh project (no
// Pe.Tools yet) is ready for its first toolbar choice, and the id holds once the write creates it.
test("a clean project selection reaches a ready ribbon and saves its first Page", async () => {
  const f = await fixture();
  const firmPage = "page:@pages/firm";
  await mkdir(join(f.firm, "Pages", "firm"), { recursive: true });
  await writeFile(join(f.firm, "Pages", "firm", "index.html"), "<title>firm</title>");
  const { session, target } = projectTarget();
  const opening = session.state!.openDocuments![0]! as { projectHome?: string };
  const invoke = vi.fn(
    (
      op: string,
      input: unknown,
      _act: unknown,
      _session: unknown,
      _document: unknown,
      id?: string,
    ) =>
      Effect.gen(function* () {
        const answer = { session: "toolbar", document: null };
        if (op === "host.ops.catalog") return { value: projectCatalog, target: answer };
        expect(op).toBe("project.home.set");
        expect(input).toEqual({ path: f.pointer });
        yield* Effect.promise(() => markDispatched(id!, "bridge"));
        opening.projectHome = f.pointer; // The native write stores the pointer on the model.
        yield* Effect.promise(() =>
          recordNativeTerminal(id!, {
            kind: "wrote",
            transactions: ["set project home"],
            added: 0,
            modified: 1,
            deleted: 0,
          }),
        );
        return { value: { path: f.pointer, changed: true }, target: answer };
      }),
  );
  await withActions(
    f.root,
    async (act, base) => {
      const ribbon = async () => {
        const response = await fetch(`${base}/call`, {
          method: "POST",
          headers: {
            ...contextHeaders(),
            "content-type": "application/json",
            "x-pe-bridge-session-id": "toolbar",
            "x-pe-document-key": encodeURIComponent(target.key),
            "x-pe-document-fence": encodeURIComponent(JSON.stringify(target.fence)),
          },
          body: JSON.stringify({
            key: "toolbar.ribbon.read",
            request: { picker: { tier: "project", keys: [firmPage] } },
          }),
        });
        expect(response.status, await response.clone().text()).toBe(200);
        return response.json() as Promise<{
          projectHome: string;
          projectSettingsHomeId: string | null;
          tiers: { tier: string; key: string | null; sha256: string | null }[];
          eligible?: string[];
        }>;
      };
      expect(await ribbon()).toMatchObject({ projectHome: "needs-folder" });
      expect(await act("project.home.set", { path: f.project }, target)).toMatchObject({
        state: "succeeded",
      });
      expect(await readdir(f.project)).toEqual([]);
      const ready = await ribbon();
      expect(ready).toMatchObject({
        projectHome: "ready",
        projectSettingsHomeId: expect.stringMatching(/^[0-9a-f]{64}$/),
        eligible: [firmPage],
      });
      expect(
        await act(
          "settings.tiers.write",
          {
            owner: "toolbar",
            tier: "project",
            path: ["ribbon"],
            value: firmPage,
            expectedSha256: null,
            expectedHomeId: ready.projectSettingsHomeId,
          },
          target,
        ),
      ).toMatchObject({ state: "succeeded" });
      const saved = join(f.project, "Pe.Tools", "Settings", "toolbar.json");
      expect(JSON.parse(await readFile(saved, "utf8"))).toMatchObject({ ribbon: firmPage });
      const after = await ribbon();
      expect(after.projectSettingsHomeId).toBe(ready.projectSettingsHomeId);
      expect(after.tiers.find((tier) => tier.tier === "project")).toMatchObject({ key: firmPage });
    },
    detachedBridge({ list: Effect.sync(() => [session]), invoke }),
  );
});

// D10: the configured firm path is a junction to this project's Pe.Tools folder. The spellings
// differ and the folder is one, so every read refuses the project tier and the picker never writes.
test("a firm path that is a junction to the project's Pe.Tools folder is never also the project home", async () => {
  const f = await fixture();
  const child = join(f.project, "Pe.Tools");
  await mkdir(child);
  await rm(f.firm, { recursive: true });
  await symlink(child, f.firm, "junction");
  const paths = await import("@pe/host-contracts/product-paths");
  const { projectSettingsHomeId } = await import("@pe/host-internal/settings-files");
  expect(paths.firmHome().root).toBe(f.firm);
  expect(paths.projectHome(f.pointer)).toBeNull();
  expect(await paths.resolveProjectHome(f.pointer, f.firm)).toBeNull();
  expect(
    (await paths.resolveHomes([f.pointer])).get(f.pointer)!.some((home) => home.tier === "project"),
  ).toBe(false);
  expect(projectSettingsHomeId(f.pointer)).toBeNull();
  await expect(bindProjectFolder(f.project)).rejects.toThrow("is the firm home");
  const { session, target } = projectTarget();
  const invoke = vi.fn((op: string) =>
    Effect.succeed({
      value: op === "host.ops.catalog" ? projectCatalog : null,
      target: { session: "toolbar", document: null },
    }),
  );
  await withActions(
    f.root,
    async (act) => {
      expect(await act("project.home.set", { path: f.project }, target)).toMatchObject({
        state: "failed",
        error: expect.stringContaining("is the firm home"),
      });
    },
    detachedBridge({ list: Effect.succeed([session]), invoke }),
  );
  expect(invoke.mock.calls.map(([op]) => op)).not.toContain("project.home.set");
});

// D13: the child resolves but the firm lookup fails; the fallback compares configured spellings.
test("an unresolvable firm still refuses a pointer that spells the firm home", async () => {
  const f = await fixture();
  const paths = await import("@pe/host-contracts/product-paths");
  const machine = paths.machineFacts();
  let asked = 0;
  const real = (path: string) =>
    path.toLowerCase() === f.firm.toLowerCase() && asked++ > 0 ? null : machine.real(path);
  expect(paths.acceptProjectHome("Standards", f.firm, { entry: machine.entry, real })).toEqual({
    kind: "refused",
    reason: "firm-alias",
  });
});

// D12: the firm is a junction to one project's Pe.Tools; a sibling project whose name only
// case-folds to the same string (`İ` vs `i` + U+0307) is a different directory and still binds.
test("a distinct project whose name case-folds like the firm's target still binds", async () => {
  const f = await fixture();
  const first = join(f.shared, "Projects", "Jobİ");
  const second = join(f.shared, "Projects", "Jobi̇");
  await mkdir(join(first, "Pe.Tools"), { recursive: true });
  await mkdir(join(second, "Pe.Tools"), { recursive: true });
  await rm(f.firm, { recursive: true });
  await symlink(join(first, "Pe.Tools"), f.firm, "junction");
  const paths = await import("@pe/host-contracts/product-paths");
  const { projectSettingsHomeId } = await import("@pe/host-internal/settings-files");
  const pointer = "Projects/Jobi̇";
  expect(paths.projectHome(pointer)).toBe(join(second, "Pe.Tools"));
  expect(await paths.resolveProjectHome(pointer, f.firm)).toBe(join(second, "Pe.Tools"));
  expect(projectSettingsHomeId(pointer)).not.toBeNull();
  expect(await bindProjectFolder(second)).toEqual({ pointer });
  expect(paths.projectHome("Projects/Jobİ")).toBeNull();
});
