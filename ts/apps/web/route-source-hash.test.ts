import { afterEach, expect, test } from "vite-plus/test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import {
  buildBuiltinClosure,
  buildBuiltinClosures,
  writeBuiltinClosurePin,
} from "./route-source-hash.ts";
import { canonicalRouteJson } from "../../packages/agent-contracts/src/route-graph.ts";
import { builtinData as bodyData } from "../../packages/agent-contracts/src/route-kernel.fixtures.ts";
import {
  currentRouteStartupProjection,
  routeMemberId,
  routeMemberPath,
  routePackageStore,
  routeStartupOwner,
  routeStartupSourceHash,
} from "./route-startup.ts";
// Source identity witnesses the emitted discovery graph, independently of body-kind fixtures.
const { stages: _stages, stageOrder: _order, predicates: _predicates, ...baseData } = bodyData;
const builtinData = { ...baseData, verbs: {}, band: [] };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "route-u4-"));
  roots.push(root);
  const sources: Record<string, string> = {
    "entry.ts":
      'import config from "./config.json"; export { config }; import { body } from "./body"; import { schema } from "./schema"; import { render } from "./renderer"; import { seed } from "./seed"; import { codec } from "./codec"; import { migrate } from "./migration"; export const route = {body,schema,render,seed,codec,migrate};\n',
    "renderer.ts": 'import image from "./image.png"; export const render = () => image;\n',
    "config.json": '{"resolution":"v1"}\n',
  };
  for (const name of ["body", "schema", "seed", "codec", "migration"])
    sources[name + ".ts"] = `export const ${name === "migration" ? "migrate" : name} = () => 1;\n`;
  for (const [file, source] of Object.entries(sources)) writeFileSync(join(root, file), source);
  writeFileSync(join(root, "image.png"), Buffer.from([0, 255, 13, 10]));
  const options = {
    root,
    identityRoot: root,
    packageStore: join(root, "store"),
    data: builtinData,
    variants: [
      { client: "web" as const, entry: join(root, "entry.ts") },
      { client: "pea" as const, entry: join(root, "entry.ts") },
    ],
  };
  return { root, sources, options, build: () => buildBuiltinClosure(options) };
}

test("a test-named dependency is captured by the real resolver and invalidates receipt reuse", async () => {
  const f = fixture();
  execFileSync("git", ["init", "--quiet"], { cwd: f.root });
  mkdirSync(join(f.root, "ts/apps/web/src/a"), { recursive: true });
  const dependency = join(f.root, "ts/value.test.ts");
  writeFileSync(dependency, "export const value = 1;\n");
  writeFileSync(join(f.root, "entry.ts"), 'export { value } from "./ts/value.test.ts";\n');
  const closure = await f.build();
  expect(closure.envelope.modules.map((member) => member.id)).toContain("ts/value.test.ts");
  const receipt = {
    checkout: routeStartupOwner(f.root),
    sourceHash: routeStartupSourceHash(f.root),
    projections: {
      [join(f.root, "ts/apps/web/src/a/source-closure.generated.json")]:
        canonicalRouteJson(closure),
    },
  };
  expect(currentRouteStartupProjection(f.root, receipt)).toBe(true);
  writeFileSync(dependency, "export const value = 2;\n");
  expect(routeStartupSourceHash(f.root)).not.toBe(receipt.sourceHash);
  expect(currentRouteStartupProjection(f.root, receipt)).toBe(false);
});
test("actual resolver closes all module kinds; source, asset and imported JSON mutations change identity; EOLs do not", async () => {
  const f = fixture();
  const first = await f.build();
  expect(first.envelope.modules.map((m) => m.id)).toEqual(
    expect.arrayContaining([
      "body.ts",
      "schema.ts",
      "seed.ts",
      "codec.ts",
      "migration.ts",
      "renderer.ts",
      "image.png",
    ]),
  );
  expect(first.envelope.variants.map((v) => v.client)).toEqual(["pea", "web"]);
  expect(canonicalRouteJson(first)).not.toContain(f.root);
  for (const [file, source] of Object.entries(f.sources)) {
    writeFileSync(
      join(f.root, file),
      source + (file.endsWith("json") ? " " : "export const mutation = 42;\n"),
    );
    expect((await f.build()).fingerprint, file).not.toBe(first.fingerprint);
    writeFileSync(join(f.root, file), source);
  }
  writeFileSync(join(f.root, "image.png"), Buffer.from([0, 255, 10]));
  expect((await f.build()).fingerprint).not.toBe(first.fingerprint);
  writeFileSync(join(f.root, "image.png"), Buffer.from([0, 255, 13, 10]));
  for (const [file, source] of Object.entries(f.sources))
    writeFileSync(join(f.root, file), source.replaceAll("\n", "\r\n"));
  expect((await f.build()).fingerprint).toBe(first.fingerprint);
}, 60_000);
test("shared client entries resolve once and retain both client identities", async () => {
  const f = fixture();
  const before = await f.build();
  const resolved: string[] = [];
  const closure = await buildBuiltinClosure({
    ...f.options,
    config: {
      plugins: [
        {
          name: "count-entry-builds",
          transform(_code, id) {
            if (id === join(f.root, "entry.ts").replaceAll("\\", "/")) resolved.push(id);
          },
        },
      ],
    },
  });
  expect(resolved).toHaveLength(1);
  expect(closure).toEqual(before);
  expect(closure.envelope.variants.map((variant) => variant.client)).toEqual(["pea", "web"]);
});

test("explicit roots are portable and producer works in another process cwd", async () => {
  const f = fixture();
  const first = await f.build();
  expect((await fixture().build()).fingerprint).toBe(first.fingerprint);
  const producer = fileURLToPath(new URL("./route-source-hash.ts", import.meta.url));
  const jiti = pathToFileURL(createRequire(import.meta.url).resolve("jiti")).href;
  const runner = join(f.root, "probe.mjs");
  writeFileSync(
    runner,
    `import {createJiti} from ${JSON.stringify(jiti)}; const jiti=createJiti(import.meta.url); const {buildBuiltinClosure}=await jiti.import(${JSON.stringify(producer)}); console.log((await buildBuiltinClosure(${JSON.stringify(f.options)})).fingerprint);`,
  );
  mkdirSync(join(f.root, "elsewhere"));
  const cwd = process.cwd();
  expect(
    execFileSync(process.execPath, [runner], {
      cwd: join(f.root, "elsewhere"),
      encoding: "utf8",
    }).trim(),
  ).toBe(first.fingerprint);
  expect(process.cwd()).toBe(cwd);
}, 60_000);
test("computed imports refuse, external content integrity affects the envelope", async () => {
  const f = fixture();
  writeFileSync(
    join(f.root, "entry.ts"),
    "export const load = (path: string) => import(/* @vite-ignore */ path);",
  );
  await expect(f.build()).rejects.toThrow("Unresolved dynamic import");
  writeFileSync(join(f.root, "entry.ts"), 'export { body } from "external-library";');
  const build = (text: string) =>
    buildBuiltinClosure({
      ...f.options,
      externals: [{ id: "external-library", bytes: Buffer.from(text) }],
    });
  const first = await build("one");
  expect(first.envelope.externals).toHaveLength(1);
  expect((await build("two")).fingerprint).not.toBe(first.fingerprint);
  await expect(buildBuiltinClosure({ ...f.options, identityRoot: "relative" })).rejects.toThrow(
    "absolute path",
  );
});

test("builtin closures hash independently in declaration order", async () => {
  const f = fixture();
  const options = ["pumps", "pipe-systems"].map((key) => ({
    ...f.options,
    data: { ...builtinData, key, address: `/${key}`, work: { ...builtinData.work, route: key } },
  }));
  const closures = await buildBuiltinClosures(options);
  expect([...closures.keys()]).toEqual(["pumps", "pipe-systems"]);
  const alone = await buildBuiltinClosures([options[0]!]);
  expect(alone.get("pumps")).toEqual(closures.get("pumps"));
});

test("the producer replaces a stale closure in one step and leaves a fresh one untouched", async () => {
  const f = fixture();
  const closure = await f.build();
  const path = join(f.root, "pin.json");
  writeFileSync(path, "stale");
  const text = canonicalRouteJson(closure) + "\n";
  writeBuiltinClosurePin(path, text);
  expect(readFileSync(path, "utf8")).toBe(text);
  const before = statSync(path).mtimeMs;
  writeBuiltinClosurePin(path, text);
  expect(statSync(path).mtimeMs).toBe(before);
});

// COMMON 27: files visible to the build are not route dependencies unless imported.
test("host package and Vite config edits do not repin a closure", async () => {
  const f = fixture();
  mkdirSync(join(f.root, "host"));
  const manifest = join(f.root, "host/package.json");
  const config = join(f.root, "vite.config.ts");
  writeFileSync(manifest, '{"version":"1","scripts":{"test":"one"}}');
  writeFileSync(config, "export default { build: { minify: false } };");
  const build = () => buildBuiltinClosure({ ...f.options, config: { configFile: config } });
  const first = await build();
  writeFileSync(manifest, '{"version":"2","scripts":{"test":"two"}}');
  expect((await build()).fingerprint).toBe(first.fingerprint);
  writeFileSync(config, "export default { build: { minify: true } };");
  expect((await build()).fingerprint).toBe(first.fingerprint);
  expect(first.envelope.inputs).toEqual([]);
  expect(first.envelope.modules.map((member) => member.id)).not.toContain("vite.config.ts");
});

/** A checkout whose install record names a shared store outside it, as pnpm writes it. */
function storeFixture(recorded?: (store: string, modules: string) => string) {
  const f = fixture();
  const store = realpathSync(mkdtempSync(join(tmpdir(), "route-store-")));
  roots.push(store, store + "-sibling");
  const modules = join(f.root, "ts/node_modules");
  mkdirSync(modules, { recursive: true });
  writeFileSync(
    join(modules, ".modules.yaml"),
    JSON.stringify({ virtualStoreDir: recorded?.(store, modules) ?? store }),
  );
  return { ...f, store, options: { ...f.options, packageStore: store } };
}

test("a shared-store file gets a store name that resolves back; a file under neither root is refused", () => {
  const f = storeFixture();
  const file = join(f.store, "@/zod/4.3.6/hash/node_modules/zod/index.js");
  expect(routePackageStore(f.root)).toBe(f.store);
  expect(routeMemberId(f.root, f.store, join(f.root, "ts/a.ts"))).toBe("ts/a.ts");
  const id = routeMemberId(f.root, f.store, file);
  expect(id).toBe("pnpm-store:@/zod/4.3.6/hash/node_modules/zod/index.js");
  expect(routeMemberPath(f.root, id)).toBe(file);
  for (const stray of [join(tmpdir(), "stray.ts"), join(f.store + "-sibling", "index.js")])
    expect(() => routeMemberId(f.root, f.store, stray)).toThrow("Source outside identity root");
  for (const escape of ["pnpm-store:../stray.ts", "../stray.ts"])
    expect(() => routeMemberPath(f.root, escape)).toThrow("outside its root");
});

test("the install record may name the store relative to node_modules; no record says to install", () => {
  const f = storeFixture((store, modules) => relative(modules, store));
  expect(routePackageStore(f.root)).toBe(f.store);
  // The bundler reports real paths, so a store recorded through a link names its real folder.
  const linked = storeFixture((store, modules) => {
    symlinkSync(store, join(modules, "linked-store"), "junction");
    return join(modules, "linked-store");
  });
  expect(routePackageStore(linked.root)).toBe(linked.store);
  const bare = fixture();
  expect(() => routePackageStore(bare.root)).toThrow(/No install record at .*run `vp i/);
});

test("a receipt re-reads a shared-store member and catches one changed byte", async () => {
  const f = storeFixture();
  execFileSync("git", ["init", "--quiet"], { cwd: f.root });
  mkdirSync(join(f.root, "ts/apps/web/src/a"), { recursive: true });
  const dependency = join(f.store, "@/dep/1.0.0/hash/node_modules/dep/index.js");
  mkdirSync(join(dependency, ".."), { recursive: true });
  writeFileSync(dependency, "export const value = 1;\n");
  writeFileSync(
    join(f.root, "entry.ts"),
    `export { value } from ${JSON.stringify(dependency.replaceAll("\\", "/"))};\n`,
  );
  const closure = await buildBuiltinClosure(f.options);
  expect(closure.envelope.modules.map((member) => member.id)).toContain(
    "pnpm-store:@/dep/1.0.0/hash/node_modules/dep/index.js",
  );
  expect(canonicalRouteJson(closure)).not.toContain(f.store.replaceAll("\\", "/"));
  const receipt = {
    checkout: routeStartupOwner(f.root),
    sourceHash: routeStartupSourceHash(f.root),
    projections: {
      [join(f.root, "ts/apps/web/src/a/source-closure.generated.json")]:
        canonicalRouteJson(closure),
    },
  };
  expect(currentRouteStartupProjection(f.root, receipt)).toBe(true);
  writeFileSync(dependency, "export const value = 2;\n");
  expect(currentRouteStartupProjection(f.root, receipt)).toBe(false);
});
