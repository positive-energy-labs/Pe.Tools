import { designLayers, ductsCoreReads } from "@pe/ducts-host";
import { documentKeySchema, feedDep } from "@pe/host-contracts/agent";
import {
  ContentStore,
  FactClock,
  hostCoreLayer,
  ReadDoor,
  RequestIdentity,
  RevitFleet,
} from "@pe/host-core";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import {
  createInMemoryTestLayer,
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { fence, session } from "../../../packages/host-core/tests/journal-harness.ts";
import {
  acquireContentRoots,
  contentRootsRefreshMs,
  observeContentRoots,
} from "../src/content-roots.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { productReads } from "../src/product-executors.generated.ts";
import { SSE_EVENT_TYPES } from "@pe/host-contracts/pe-revit-contract";
import { settle } from "./effect-test.ts";

const fixture = readFileSync(
  join(
    import.meta.dirname,
    "../../../products/ducts/domain/src/fixtures/catalogs/price-lbp/catalog.json",
  ),
  "utf8",
);
const manifest = (id: string, file = "lbp.pdf") =>
  fixture.replace("price-lbp-15a", id).replace('"lbp.pdf"', JSON.stringify(file));
const folder = (root: string, name: string) => {
  const dir = join(root, "Catalogs", name);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const seed = (root: string, name: string, id = name) => {
  const dir = folder(root, name);
  writeFileSync(join(dir, "catalog.json"), manifest(id));
  writeFileSync(join(dir, "lbp.pdf"), "%PDF");
  return dir;
};
const key = documentKeySchema.parse("ducts-project");
const identity = RequestIdentity.of({
  requestId: "catalog",
  caller: { kind: "human", via: "local" },
  readOnly: true,
});

async function boot(scope: Scope.Closeable, root: string, firm?: string) {
  const { layer, controls } = createInMemoryTestLayer();
  const ports = Layer.merge(
    layer,
    desktopContentStoreLayer({
      config: resolveDesktopHostConfig(),
      resolveHomes: async () => [
        { tier: "user", root },
        ...(firm ? [{ tier: "firm" as const, root: firm }] : []),
      ],
    }),
  );
  const ctx = await settle(
    Layer.buildWithScope(
      hostCoreLayer({ reads: [...productReads, designLayers] }).pipe(Layer.provideMerge(ports)),
      scope,
    ),
  );
  const read = (read: string, args: unknown) =>
    settle(
      Context.get(ctx, ReadDoor)
        .value({ read, args })
        .pipe(Effect.provideService(RequestIdentity, identity)),
    );
  const catalogs = async (target: typeof key | null = null) => {
    const { value, deps } = await read(ductsCoreReads.catalogs.key, { target });
    return { ...ductsCoreReads.catalogs.output.parse(value), deps };
  };
  const fleet = Context.get(ctx, RevitFleet);
  const documents = async () => (await settle(fleet.roster)).documents;
  let currentProjectHome: string | null = null;
  const open = async (projectHome: string, seq: number) => {
    currentProjectHome = projectHome;
    const opening = {
      incarnationId: `${fence.incarnationId}-${seq}`,
      openId: fence.openId,
      keyEpoch: 0,
    };
    if (seq === 1) {
      await settle(
        controls.revit.setHandler("ducts", (_sid, req) =>
          Effect.succeed(
            makeOpEnvelope({
              requestId: req.requestId,
              opName: req.opName,
              verdict: "committed",
              effectKnowledge: "confirmed",
              result: {
                state: "bound",
                path: currentProjectHome,
                set: null,
                from: null,
                username: "test",
              },
            }),
          ),
        ),
      );
      await settle(controls.revit.addSession(session("ducts")));
    }
    const doc = makeTrackedDoc({
      key,
      openIncarnationId: opening.incarnationId,
      openSequence: Number(opening.openId) || 1,
      revisionSequence: seq,
      title: "Hospital",
      isActive: true,
    });
    await settle(controls.revit.setDocs("ducts", [doc]));
    await expect
      .poll(async () => {
        await settle(
          controls.revit.pushEvent(
            "ducts",
            makeSseEvent(seq, SSE_EVENT_TYPES.docOpened, doc as never),
          ),
        );
        return (await documents())[0]?.act.fence;
      })
      .toEqual(opening);
    await settle(
      fleet.dispatch({
        requestId: `project-home-${seq}`,
        intentSha: `sha-${seq}` as never,
        sessionId: "ducts",
        key: "project.home.get",
        body: {},
        target: { key, fence: opening },
        via: null,
      }),
    );
  };
  return {
    catalogs,
    read,
    open,
    store: Context.get(ctx, ContentStore),
    clock: Context.get(ctx, FactClock),
  };
}

test("registered catalogs keep the readable folders and findings from each home", async ({
  onTestFinished,
}) => {
  const scope = Scope.makeUnsafe();
  onTestFinished(() => settle(Scope.close(scope, Exit.void)));
  const user = join(process.env.PE_TOOLS_PRODUCT_HOME!, "catalog-user");
  const firm = join(user, "..", "catalog-firm");
  const outside = join(user, "..", "other");
  seed(user, "alpha");
  seed(user, ".hidden");
  seed(user, "dup");
  seed(firm, "copy", "dup");
  seed(firm, "omega");
  folder(user, "empty");
  writeFileSync(join(folder(user, "readme"), "readme.txt"), "no manifest");
  const shared = folder(user, "shared");
  writeFileSync(join(user, "shared.json"), manifest("alias"));
  symlinkSync(join(user, "shared.json"), join(shared, "catalog.json"), "file");
  writeFileSync(join(shared, "lbp.pdf"), "%PDF");
  if (process.platform === "linux") chmodSync(join(shared, "lbp.pdf"), 0);

  writeFileSync(join(folder(user, "bad"), "catalog.json"), "{");
  writeFileSync(join(folder(user, "invalid"), "catalog.json"), "{}");
  writeFileSync(join(folder(user, "missing"), "catalog.json"), manifest("missing"));
  const escaped = seed(outside, "external");
  symlinkSync(escaped, join(user, "Catalogs", "escaped"), "dir");
  symlinkSync(
    join(escaped, "catalog.json"),
    join(folder(user, "external-json"), "catalog.json"),
    "file",
  );
  writeFileSync(join(folder(user, "external-json"), "lbp.pdf"), "%PDF");
  writeFileSync(join(folder(user, "external-source"), "catalog.json"), manifest("escape"));
  symlinkSync(join(escaped, "lbp.pdf"), join(folder(user, "external-source"), "lbp.pdf"), "file");
  const linked = seed(join(user, "other"), "contained");
  symlinkSync(linked, join(user, "Catalogs", "linked"), "dir");
  symlinkSync(linked, join(linked, "cycle"), "dir");
  symlinkSync(join(user, "missing-dir"), join(user, "Catalogs", "dangling"), "dir");
  symlinkSync(join(user, "Catalogs"), join(user, "Catalogs", "loop"), "dir");
  const host = await boot(scope, user, firm);
  const answer = await host.catalogs();
  expect(answer.tables.alpha?.title).toBe("Price LBP/LBPH Core 15A");
  expect(Object.keys(answer.tables)).toEqual(["alpha", "contained", "alias", "omega"]);
  expect(answer.tables.contained?.home).toEqual({
    tier: "user",
    file: "Catalogs/linked/catalog.json",
  });
  expect(answer.tables.omega?.home.tier).toBe("firm");
  expect(answer.findings.map((x) => x.split(":")[0])).toEqual([
    "bad",
    "empty",
    "external-json",
    "external-source",
    "invalid",
    "missing",
    "readme",
    "Duplicate catalog table dup; no table with this id is admitted",
  ]);
  expect(answer.findings).toContain("empty: catalog.json is missing");
  expect(answer.findings).toContain("readme: catalog.json is missing");
  expect(answer.findings).toContain(
    "external-source: Source must be a file inside its catalog: lbp.pdf",
  );
});

test("project catalogs with no settings follow the opening; host writes invalidate the read", async ({
  onTestFinished,
}) => {
  const scope = Scope.makeUnsafe();
  const user = process.env.PE_TOOLS_PRODUCT_HOME!;
  const drive = join(user, "..", "drive");
  const firm = join(drive, "Software", "Pe.Tools");
  const previous = process.env.PE_TOOLS_SHARED_ROOT;
  process.env.PE_TOOLS_SHARED_ROOT = firm;
  onTestFinished(async () => {
    await settle(Scope.close(scope, Exit.void));
    if (previous === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
    else process.env.PE_TOOLS_SHARED_ROOT = previous;
  });
  mkdirSync(join(firm, "Settings"), { recursive: true });
  writeFileSync(
    join(firm, "Settings", "ducts.json"),
    JSON.stringify({ version: "office", criteria: { healBoxIn: 42 } }),
  );
  for (const project of ["A", "B"]) seed(join(drive, "Projects", project, "Pe.Tools"), project);
  const host = await boot(scope, user, firm);
  await host.open("Projects/A", 1);
  const a = await host.catalogs(key);
  expect(Object.keys(a.tables)).toEqual(["A"]);
  expect(a.tables.A?.home.tier).toBe("project");
  expect(a.deps).toContain(feedDep.document(key));
  expect(Object.keys((await host.catalogs()).tables)).toEqual([]);
  await host.open("Projects/B", 2);
  const b = await host.catalogs(key);
  expect(Object.keys(b.tables)).toEqual(["B"]);
  const project = await settle(host.store.locate("Projects/B"));
  if (project._tag === "None") throw Error("missing project");
  const source = { ...project.value, relPath: "Catalogs/B/lbp.pdf" };
  const meta = { ...project.value, relPath: "Catalogs/B/catalog.json" };
  const manifestDep = feedDep.file(meta.homeId, meta.relPath);
  const sourceDep = feedDep.file(source.homeId, source.relPath);
  expect(b.deps).toEqual(expect.arrayContaining([manifestDep, sourceDep]));
  const edit = await settle(host.clock.last);
  await settle(host.store.write(meta, new TextEncoder().encode(manifest("edited")), "any"));
  await expect.poll(() => settle(host.clock.moved(edit, [manifestDep]))).toEqual([manifestDep]);
  expect(Object.keys((await host.catalogs(key)).tables)).toEqual(["edited"]);
  const before = await settle(host.clock.last);
  await settle(host.store.remove(source, "any"));
  await expect.poll(() => settle(host.clock.moved(before, [sourceDep]))).toEqual([sourceDep]);
  const removed = await host.catalogs(key);
  expect(Object.keys(removed.tables)).toEqual([]);
  expect(removed.findings).toContain("B: Source must be a file inside its catalog: lbp.pdf");
  const office = (await settle(host.store.homes)).find((h) => h.tier === "firm")!;
  const prev = await settle(host.clock.last);
  await settle(
    host.store.write(
      { ...office, relPath: "Settings/ducts.json" },
      new TextEncoder().encode('{"version":"changed","criteria":{"healBoxIn":54}}'),
      "any",
    ),
  );
  await expect
    .poll(() => settle(host.clock.moved(prev, [feedDep.settings("firm", "ducts")])))
    .toEqual([feedDep.settings("firm", "ducts")]);
  expect(removed.deps).toContain(feedDep.settings("firm", "ducts"));
  const after = await host.read(designLayers.key, key);
  expect(after.value).toMatchObject({
    firm: { present: true, firm: { version: "changed", criteria: { healBoxIn: 54 } } },
  });
  const settings = { ...office, relPath: "Settings/ducts.json" };
  await settle(host.store.write(settings, new TextEncoder().encode("{"), "any"));
  expect((await host.read(designLayers.key, key)).value).toMatchObject({
    firm: { present: false, error: expect.any(String) },
  });
  await settle(host.store.remove(settings, "any"));
  expect((await host.read(designLayers.key, key)).value).toMatchObject({
    firm: { present: false, path: settings.relPath },
  });
});

test("two concurrent hosts cannot resolve the other host's catalogs or addresses", async ({
  onTestFinished,
}) => {
  const scope = Scope.makeUnsafe();
  onTestFinished(() => settle(Scope.close(scope, Exit.void)));
  const base = process.env.PE_TOOLS_PRODUCT_HOME!;
  const [a, b] = await Promise.all(
    ["a", "b"].map(async (name) => {
      const root = join(base, name);
      seed(root, "shared", name);
      return boot(scope, root);
    }),
  );
  const [first, second] = await Promise.all([a.catalogs(), b.catalogs()]);
  expect(Object.keys(first.tables)).toEqual(["a"]);
  expect(Object.keys(second.tables)).toEqual(["b"]);
  const [home] = await settle(a.store.homes);
  const borrowed = await settle(Effect.result(b.store.folders({ ...home!, relPath: "Catalogs" })));
  expect(borrowed).toMatchObject({ _tag: "Failure", failure: { code: "home-unavailable" } });
});

test("a linked Catalogs root cannot escape; only real files inside a catalog count as sources", async ({
  onTestFinished,
}) => {
  const scope = Scope.makeUnsafe();
  onTestFinished(() => settle(Scope.close(scope, Exit.void)));
  const root = join(process.env.PE_TOOLS_PRODUCT_HOME!, "containment");
  const outside = join(root, "..", "outside");
  const external = seed(outside, "external");
  mkdirSync(root, { recursive: true });
  symlinkSync(join(outside, "Catalogs"), join(root, "Catalogs"), "dir");
  const host = await boot(scope, root);
  const escaped = await host.catalogs();
  expect(Object.keys(escaped.tables)).toEqual([]);
  expect(escaped.findings).toEqual([]);
  const sibling = seed(outside, "sibling");
  const linked = folder(outside, "inside");
  writeFileSync(join(linked, "catalog.json"), manifest("linked", "nested/../alias.pdf"));
  writeFileSync(join(linked, "inside.pdf"), "%PDF");
  symlinkSync(join(linked, "inside.pdf"), join(linked, "alias.pdf"), "file");
  symlinkSync(join(sibling, "lbp.pdf"), join(external, "other.pdf"), "file");
  writeFileSync(join(external, "catalog.json"), manifest("cross", "other.pdf"));
  writeFileSync(
    join(folder(outside, "traversal"), "catalog.json"),
    manifest("escape", "../sibling/lbp.pdf"),
  );
  const other = await boot(scope, outside);
  const result = await other.catalogs();
  expect(Object.keys(result.tables)).toEqual(["linked", "sibling"]);
  expect(result.findings).toEqual([
    "external: Source must be a file inside its catalog: other.pdf",
    "traversal: Source must be a file inside its catalog: ../sibling/lbp.pdf",
  ]);
  const [home] = await settle(other.store.homes);
  const dirs = await settle(other.store.folders({ ...home!, relPath: "Catalogs" }));
  const child = dirs.find((dir) => dir.name === "inside")!;
  expect(await settle(Effect.result(child.read("../sibling/catalog.json")))).toMatchObject({
    _tag: "Failure",
    failure: { code: "invalid-path" },
  });
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "unreadable manifest or root keeps other catalogs and reports the affected tier",
  async ({ onTestFinished }) => {
    const scope = Scope.makeUnsafe();
    onTestFinished(() => settle(Scope.close(scope, Exit.void)));
    const user = join(process.env.PE_TOOLS_PRODUCT_HOME!, "locked");
    const firm = join(user, "..", "firm");
    const broken = join(seed(user, "Broken"), "catalog.json");
    seed(user, "Price", "from-user");
    seed(firm, "Price", "from-firm");
    const host = await boot(scope, user, firm);
    chmodSync(broken, 0);
    const partial = await host.catalogs();
    expect(Object.keys(partial.tables)).toEqual(["from-user", "from-firm"]);
    expect(partial.findings).toEqual([
      "Broken: Catalogs/Broken/catalog.json (user): the home refused access.",
    ]);
    const root = join(user, "Catalogs");
    chmodSync(root, 0);
    try {
      const blocked = await host.catalogs();
      expect(Object.keys(blocked.tables)).toEqual(["from-firm"]);
      expect(blocked.findings).toEqual([
        "Catalog root (user): Catalogs (user): the home refused access.",
      ]);
    } finally {
      chmodSync(root, 0o700);
    }
  },
);

test("looking for the homes again moves a read only when what it found changed", async ({
  onTestFinished,
}) => {
  const scope = Scope.makeUnsafe();
  const root = mkdtempSync(join(tmpdir(), "pe-homes-tick-"));
  const [user, drive] = [join(root, "user"), join(root, "drive", "Software", "Pe.Tools")];
  const env = {
    home: process.env.PE_TOOLS_PRODUCT_HOME,
    shared: process.env.PE_TOOLS_SHARED_ROOT,
  };
  Object.assign(process.env, { PE_TOOLS_PRODUCT_HOME: user, PE_TOOLS_SHARED_ROOT: drive });
  for (const home of [user, drive]) mkdirSync(home, { recursive: true });
  const host = await boot(scope, user, drive);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const roots = acquireContentRoots();
  onTestFinished(async () => {
    roots.close();
    vi.useRealTimers();
    await settle(Scope.close(scope, Exit.void));
    process.env.PE_TOOLS_PRODUCT_HOME = env.home;
    if (env.shared === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
    else process.env.PE_TOOLS_SHARED_ROOT = env.shared;
    rmSync(root, { recursive: true, force: true });
  });
  await roots.ready;
  let looked = 0;
  onTestFinished(observeContentRoots(() => looked++));
  const look = async () => {
    const before = looked;
    vi.advanceTimersByTime(contentRootsRefreshMs);
    for (let waited = 0; looked === before && waited < 200; waited++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(looked).toBeGreaterThan(before);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const { deps } = await host.catalogs();
  const read = await settle(host.clock.last);
  await look();
  await look();
  expect(await settle(host.clock.moved(read, deps))).toEqual([]);
  renameSync(drive, `${drive}-away`);
  await look();
  expect((await settle(host.clock.moved(read, deps))).length).toBeGreaterThan(0);
});
