import {
  bindWork,
  catalogWorks,
  decisionSubject,
  documentKeySchema,
  type CellEditRequest,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { subjectCode, uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import { hostCoreLayer, RevitRead, WorkRead, WorkRoutes, WorkWrite, writer } from "@pe/host-core";
import { makeReadings } from "@pe/host-core/readings";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { productCells, settingOwner, settingOwnerNames } from "@pe/product-catalog/contracts";
import { settingsSheet } from "@pe/product-catalog/settings-sheet";
import { RouteWorkspace } from "@pe/runtime";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { cellEditor } from "../src/cell-edit.ts";
import { createRouteRegistrations } from "../src/catalog/routes.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import {
  bindPodIndex,
  createPodIndex,
  listPackages,
  podProducts,
  productPodsRoots,
  stopPackageDiscovery,
} from "../src/pod-index.ts";
import { podReadings } from "../src/pod-readings.ts";
import { settle } from "./effect-test.ts";

const model = documentKeySchema.parse("pod-product");
const pipe = "11111111-2222-3333-4444-555555555555-0000abcd";
const row = subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse(pipe) });
const cells = {
  maxFriction: {
    home: "setting",
    default: 400,
    domain: { kind: "number", exclusiveMin: 0, unit: "Pa/m" },
  },
  chosen: {
    home: "work",
    per: "subject",
    record: true,
    domain: { kind: "number", exclusiveMin: 0, unit: "mm" },
  },
  overrides: {
    home: "work",
    per: "subject",
    domain: {
      kind: "value",
      shape: { type: "object", properties: { length: { type: "number" } } },
    },
  },
};

async function open(seed?: (dir: string) => void) {
  const pods = mkdtempSync(join(process.env.PE_TOOLS_PRODUCT_HOME!, "..", "pods-"));
  const write = (id: string, manifest: object | string, folder = id) => {
    mkdirSync(join(pods, folder), { recursive: true });
    writeFileSync(
      join(pods, folder, "pod.json"),
      typeof manifest === "string" ? manifest : JSON.stringify({ id, name: id, ...manifest }),
    );
  };
  seed?.(pods);
  let scanFails: string | undefined;
  const start = () =>
    createPodIndex({
      packages: async () => {
        if (scanFails) throw Error(scanFails);
        return listPackages({ podsRoots: pods });
      },
    });
  const held = { index: start() };
  bindPodIndex(held.index);
  const scope = Scope.makeUnsafe();
  onTestFinished(async () => {
    bindPodIndex(undefined);
    await held.index.close();
    stopPackageDiscovery();
    await settle(Scope.close(scope, Exit.void));
  });
  const ctx = await settle(
    Layer.buildWithScope(
      hostCoreLayer().pipe(
        Layer.provideMerge(
          Layer.merge(
            createInMemoryTestLayer().layer,
            desktopContentStoreLayer({ config: resolveDesktopHostConfig() }),
          ),
        ),
      ),
      scope,
    ),
  );
  const workspace = new RouteWorkspace({
    registrations: createRouteRegistrations((effect) => settle(effect.pipe(Effect.provide(ctx)))),
    derived: () => podProducts().map(({ product, closed }) => ({ spec: product.work, closed })),
    workRead: Context.get(ctx, WorkRead),
    workWrite: Context.get(ctx, WorkWrite),
    workRoutes: Context.get(ctx, WorkRoutes),
    run: (effect) => settle(effect.pipe(Effect.provide(FeedDepsNoopLayer))),
  });
  await workspace.ready;
  const by = await settle(
    writer({
      caller: { kind: "human", via: "local", person: "ada" } as never,
      requestId: crypto.randomUUID(),
      readOnly: false,
    }).pipe(Effect.provide(ctx)),
  );
  const edit = cellEditor({
    workspace,
    documents: async () => [],
    admit: async () => null,
    closed: (route) => workspace.closed(route) ?? null,
  });
  const choose = async (product: string, value: number, cell = "chosen") => {
    const key = bindWork(product, model);
    return edit(
      {
        edits: [{ target: { at: "cell", product, cell, subject: row }, value }],
        seen: [{ key, revision: (await workspace.view(key, product))?.revision ?? 0 }],
        meta: {
          surface: { kind: "page", id: `${product}/sizing` },
          gestureId: crypto.randomUUID(),
        },
      } as CellEditRequest,
      by,
    );
  };
  const chosen = async (product: string) =>
    (
      (await workspace.view(bindWork(product, model), product))?.doc as {
        chosen?: Record<string, { edit?: { value: unknown } }>;
      }
    )?.chosen?.[row]?.edit?.value;
  return {
    get index() {
      return held.index;
    },
    restart: async () => {
      await held.index.close();
      stopPackageDiscovery();
      bindPodIndex((held.index = start()));
      await held.index.ready;
    },
    write,
    choose,
    chosen,
    workspace,
    failScans: (reason?: string) => void (scanFails = reason),
  };
}

test("a Pod's cells become a product: a setting owner, a Work route and catalog cells", async () => {
  const h = await open();
  h.write("hydro", {
    cells: { ...cells, broken: { home: "work", domain: { kind: "number", unit: 3 } } },
    readings: {
      publishes: { "hydro.sizing": { fields: { diameter: { unit: "mm" } } } },
      consumes: ["mep.system.members"],
    },
  });
  await h.index.refresh();

  const [pod] = h.index.packages();
  expect(pod!.diagnostics.map((d) => d.message).join("\n")).toMatch(/cells\.broken: domain/);
  expect(Object.keys(pod!.product!.cells)).toEqual(["maxFriction", "chosen", "overrides"]);
  expect(pod!.product).toMatchObject({
    cells: { chosen: { recordable: true, label: "chosen", per: "subject" } },
    publishes: { "hydro.sizing": { fields: { diameter: { unit: "mm" } } } },
    consumes: ["mep.system.members"],
  });

  expect(settingOwnerNames()).toContain("hydro");
  expect(settingOwner("hydro")!.accepts(["maxFriction"], 250, "firm")).toBe(true);
  expect(settingOwner("hydro")!.accepts(["maxFriction"], 0, "firm")).toBe(false);
  expect(settingsSheet().bindings["hydro.maxFriction"]).toMatchObject({
    default: 400,
    home: { at: "setting", owner: "hydro", path: ["maxFriction"] },
  });
  expect(productCells("hydro")!.chosen).toMatchObject({ per: "subject", home: { at: "local" } });
  expect(h.workspace.list().map(({ route }) => route)).toContain("hydro");

  expect(await h.choose("hydro", 25)).toMatchObject({ ok: true });
  expect(await h.chosen("hydro")).toBe(25);
  expect(await h.choose("hydro", -1)).toMatchObject({ ok: false, kind: "refused" });
  expect(await h.choose("hydro", { length: 3 } as never, "overrides")).toMatchObject({ ok: true });
});

test("a Pod with no cells is no product: no setting owner, no Work route and no draft", async () => {
  const h = await open();
  h.write("plain", { description: "reads only" });
  await h.index.refresh();

  const [pod] = h.index.packages();
  expect(pod).toMatchObject({ id: "plain", diagnostics: [] });
  expect(pod!.product).toBeUndefined();
  expect(podProducts()).toEqual([]);
  expect(settingOwnerNames()).not.toContain("plain");
  expect(h.workspace.list().map(({ route }) => route)).not.toContain("plain");
  expect(await h.chosen("plain")).toBeUndefined();
  expect(await h.choose("plain", 1)).toMatchObject({ ok: false });
  expect(await h.chosen("plain")).toBeUndefined();
});

test("a Pod id that is a built-in screen, Work route or setting owner is refused with the reason", async () => {
  const h = await open();
  const work = Object.keys(catalogWorks).find((key) => !routeManifest.some((r) => r.key === key))!;
  for (const [n, id] of ["settings", work, "toolbar"].entries()) h.write(id, { cells }, `${n}`);
  await h.index.refresh();
  expect(h.index.packages()).toEqual([]);
  expect(
    h.index
      .inventory()
      .filter(({ id }) => id.startsWith("pod:"))
      .map(({ error }) => error),
  ).toEqual([
    expect.stringContaining("Pod id 'settings' is already the built-in screen 'settings'"),
    expect.stringContaining(`Pod id '${work}' is already the built-in Work route '${work}'`),
    expect.stringContaining("Pod id 'toolbar' is already the built-in setting owner 'toolbar'"),
  ]);
  expect(settingOwner("toolbar")!.at(["maxFriction"])).toBeNull();
});

test("a broken pod.json and a failed scan keep values readable and refuse edits until mended", async () => {
  const h = await open();
  h.write("hydro", { cells });
  await h.index.refresh();
  expect(await h.choose("hydro", 25)).toMatchObject({ ok: true });

  h.write("hydro", "{ not json");
  await h.index.refresh();
  expect(await h.chosen("hydro")).toBe(25);
  const refused = await h.choose("hydro", 32);
  expect(refused).toMatchObject({ ok: false, kind: "refused" });
  expect(!refused.ok && refused.cells[0]!.reason).toMatch(/cannot be read just now .*JSON/);
  expect(await h.chosen("hydro")).toBe(25);

  h.write("hydro", { cells });
  await h.index.refresh();
  expect(await h.choose("hydro", 32)).toMatchObject({ ok: true });

  h.failScans("the Pods drive is offline");
  await h.index.refresh().catch(() => {});
  expect(h.index.listingOutcome()).toMatchObject({ state: "unknown" });
  expect(await h.chosen("hydro")).toBe(32);
  const offline = await h.choose("hydro", 40);
  expect(!offline.ok && offline.cells[0]!.reason).toMatch(/the Pods drive is offline/);
  h.failScans();
  await h.index.refresh();
  expect(await h.choose("hydro", 40)).toMatchObject({ ok: true });
  expect(await h.chosen("hydro")).toBe(40);
});

test("a cold start on a broken pod.json still reads stored Work and refuses a change", async () => {
  const h = await open();
  h.write("hydro", { cells });
  await h.index.refresh();
  expect(await h.choose("hydro", 25)).toMatchObject({ ok: true });

  h.write("hydro", "{ not json");
  await h.restart();
  expect(podProducts()).toEqual([]);
  expect(await h.chosen("hydro")).toBe(25);
  const refused = await h.choose("hydro", 32);
  expect(refused).toMatchObject({ ok: false });
  expect(!refused.ok && refused.cells[0]!.reason).toMatch(/Nothing here declares 'hydro' Work/);
  expect(await h.chosen("hydro")).toBe(25);

  h.write("hydro", { cells });
  await h.index.refresh();
  expect(await h.choose("hydro", 32)).toMatchObject({ ok: true });
});

test("a Pod publishes only names under its own id, and never one an operation or a built-in holds", async () => {
  const h = await open();
  const fields = { diameter: { unit: "mm" } };
  h.write("mep", {
    readings: {
      publishes: {
        "mep.sizing": { fields },
        "mep.system.members": { fields },
        "ducts.sizing": { fields },
      },
    },
  });
  h.write("loose", { cells: { note: { home: "work", record: true, domain: { kind: "number" } } } });
  await h.index.refresh();
  const problems = (id: string) =>
    h.index
      .listing()
      .packages.find((pod) => pod.id === id)!
      .diagnostics.map(({ message }) => message);
  expect(problems("mep")).toEqual([
    "readings.publishes.mep.system.members: the name is already a Revit operation",
    "readings.publishes.ducts.sizing: the name belongs to 'ducts'. 'mep' publishes names that start with 'mep.'",
  ]);
  expect(problems("loose")).toEqual([
    'cells.note: a recorded cell is kept per element: add "per": "subject"',
  ]);

  const registry = makeReadings();
  const release = registry.publish("mep.sizing", { fields }, () =>
    Effect.succeed({ rows: new Map() }),
  );
  const heard: string[] = [];
  const published = podReadings(registry, (name, document) => heard.push(`${name}/${document}`));
  published.follow();
  const rows = [
    {
      subject: decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse(pipe) }),
      label: "Pipe 1",
      values: { diameter: { value: 25, unit: "mm" } },
    },
  ];
  const at = (changeRevision: number, openId = "one") => [
    {
      sessionId: "s",
      act: { key: model, fence: { incarnationId: "i", openId, keyEpoch: 1 } },
      title: "",
      isActive: true,
      changeRevision,
      source: model,
    },
  ];
  let opened = at(1);
  let read = opened[0]!;
  const put = () =>
    published.put(
      "mep",
      {
        name: "mep.sizing",
        document: model,
        rows,
        readAt: { fence: read.act.fence, revision: read.changeRevision },
      },
      opened,
    );
  expect(put()).toBe("'mep.sizing' is already published by the built-in 'mep'.");
  release();
  published.follow();
  expect([put(), put()]).toEqual([null, null]);
  expect(heard).toEqual([`mep.sizing/${model}`]);
  const marked = () =>
    settle(
      (registry.consume("mep.sizing", model) as Effect.Effect<any>).pipe(
        Effect.provideService(RevitRead, {
          native: () => Effect.die("no native read"),
          documents: Effect.sync(() => opened),
        }),
        Effect.provide(FeedDepsNoopLayer),
      ),
    ).then(({ modelChanged }) => modelChanged ?? false);
  expect(await marked()).toBe(false);
  opened = [];
  expect(await marked()).toBe(false);
  for (const next of [at(2), at(2, "two")]) {
    opened = next;
    expect(await marked()).toBe(true);
    expect(put()).toBe(null);
    expect(await marked()).toBe(true);
    read = next[0]!;
    expect([put(), put()]).toEqual([null, null]);
    expect(await marked()).toBe(false);
  }
  expect(heard.splice(1)).toHaveLength(2);
  const consume = (doc = model) =>
    settle(
      (registry.consume("mep.sizing", doc) as Effect.Effect<any>).pipe(
        Effect.provideService(RevitRead, {
          native: () => Effect.die("no native read"),
          documents: Effect.sync(() => opened),
        }),
        Effect.provide(FeedDepsNoopLayer),
      ),
    );
  const neverPublished = documentKeySchema.parse("pod-product-never-published");
  expect(
    published.put("mep", { name: "mep.sizing", document: neverPublished, rows: null }, []),
  ).toBe(null);
  expect(await consume(neverPublished)).toEqual({
    ok: false,
    reason:
      "The Pod 'mep' has not published mep.sizing for this model since Pe started. Open its Page on this model.",
  });
  expect(published.put("mep", { name: "mep.sizing", document: model, rows: null }, opened)).toBe(
    null,
  );
  const withdrawn = await consume();
  expect(withdrawn).toEqual({
    ok: false,
    reason: "The Pod 'mep' withdrew mep.sizing. Read again on its Page.",
  });
  expect(published.put("mep", { name: "mep.sizing", document: model, rows: null }, opened)).toBe(
    null,
  );
  expect(heard).toHaveLength(2);
  expect(put()).toBe(null);
  expect(await marked()).toBe(false);
  expect(heard).toHaveLength(3);
  h.write("mep", {});
  await h.index.refresh();
  published.follow();
  expect(heard).toHaveLength(4);
  expect(registry.publishes("mep.sizing")).toBe(false);
});

test("unknown top-level pod.json fields emit a warning diagnostic", async () => {
  const h = await open();
  h.write("typo", {
    For: { title: "M", probes: [{ elementId: 1, uniqueId: "u" }] },
    extraKey: true,
  });
  h.write("valid-schema", {
    $schema: "https://example.invalid/pod.schema.json",
  });
  await h.index.refresh();
  const pod = h.index.listing().packages.find((p) => p.id === "typo");
  expect(pod).toBeDefined();
  expect(pod!.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "UnknownManifestField",
        path: "pod.json",
        severity: "warning",
        message: expect.stringContaining("For"),
      }),
    ]),
  );
  expect(pod!.diagnostics.find((d) => d.code === "UnknownManifestField")?.message).toContain(
    "extraKey",
  );
  const valid = h.index.listing().packages.find((p) => p.id === "valid-schema");
  expect(valid?.diagnostics.filter((d) => d.code === "UnknownManifestField")).toEqual([]);
});

test("catchUp does not loop-rescan while a known Pod's pod.json stays broken", async () => {
  const dir = join(productPodsRoots()[0]!, "broken-catchup");
  mkdirSync(join(dir, "pages", "main"), { recursive: true });
  writeFileSync(join(dir, "pages", "main", "index.html"), "<!doctype html><h1>ok</h1>");
  const valid = JSON.stringify({ id: "broken-catchup", name: "Broken Catchup" });
  writeFileSync(join(dir, "pod.json"), valid);
  const index = createPodIndex();
  onTestFinished(async () => {
    await index.close();
    rmSync(dir, { recursive: true, force: true });
    stopPackageDiscovery();
  });
  await index.ready;
  expect(await index.catchUp()).toBe(false);

  writeFileSync(join(dir, "pod.json"), valid.slice(0, -10));
  expect(await index.catchUp()).toBe(true);
  expect(
    index.listing().packages.find((p) => p.id === "broken-catchup")?.rereadFailure,
  ).toBeTruthy();
  expect(await index.catchUp()).toBe(false);

  writeFileSync(join(dir, "pod.json"), valid);
  expect(await index.catchUp()).toBe(true);
  expect(
    index.listing().packages.find((p) => p.id === "broken-catchup")?.rereadFailure,
  ).toBeUndefined();
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "catchUp recovers after a briefly unreadable Pod member file",
  async () => {
    const dir = join(productPodsRoots()[0]!, "locked-catchup");
    const pageFile = join(dir, "pages", "main", "index.html");
    mkdirSync(join(dir, "pages", "main"), { recursive: true });
    writeFileSync(pageFile, "<!doctype html><h1>v1</h1>");
    writeFileSync(join(dir, "pod.json"), JSON.stringify({ id: "locked-catchup", name: "Locked" }));
    const index = createPodIndex();
    onTestFinished(async () => {
      try {
        chmodSync(pageFile, 0o644);
      } catch {}
      await index.close();
      rmSync(dir, { recursive: true, force: true });
      stopPackageDiscovery();
    });
    await index.ready;
    expect(await index.catchUp()).toBe(false);

    writeFileSync(pageFile, "<!doctype html><h1>v2-after-unlock</h1>");
    chmodSync(pageFile, 0o000);
    expect(await index.catchUp()).toBe(true);
    expect(
      index.listing().packages.find((p) => p.id === "locked-catchup")?.rereadFailure,
    ).toBeTruthy();

    chmodSync(pageFile, 0o644);
    expect(await index.catchUp()).toBe(true);
    const recovered = index.listing().packages.find((p) => p.id === "locked-catchup");
    expect(recovered?.rereadFailure).toBeUndefined();
    const html = Buffer.from(
      recovered!.members.find((m) => m.path === "pages/main/index.html")!.bytes,
    ).toString("utf8");
    expect(html).toContain("v2-after-unlock");
  },
);
