import { stateTree } from "@pe/host-contracts/node/service-identity";
import { Effect } from "effect";
import { createJiti } from "jiti";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import {
  productExecutors,
  productReads,
} from "../../../apps/host/src/product-executors.generated.ts";
import { authorityForState } from "../../../apps/host/src/local/authority-db.ts";
import { makeDesktopBlobStore } from "../../../apps/host/src/local/blob-store.ts";
import { CaptureKinds } from "../../../packages/host-internal/src/kept-captures.ts";
import { closeSharedPeDb } from "../../../packages/host-internal/src/sqlite/pe-db.ts";
import { runEffect } from "../../../packages/host-internal/src/tests/effect-test.ts";
import {
  commandTableSource,
  generateCommandTable,
} from "../../../packages/product-catalog/scripts/command-axes.ts";
import {
  productAssemblyPaths,
  productDependencyChanges,
  renderProductAssembly,
} from "../../../packages/product-catalog/scripts/product-assembly.ts";

const ROOT = resolve(import.meta.dirname, "../../..");

const checkout = resolve(ROOT, "..");

test("every product declaration is in the checked-in assembly and workspace links", () => {
  const { outputs, dependencies } = renderProductAssembly(checkout);
  const stale = Object.entries(outputs).flatMap(([file, expected]) => {
    try {
      return readFileSync(join(checkout, file), "utf8").replaceAll("\r\n", "\n") === expected
        ? []
        : [file];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [file];
    }
  });
  expect(stale, "Run codegen:routes to project the product declarations").toEqual([]);
  expect(productDependencyChanges(checkout, dependencies).map((change) => change.file)).toEqual([]);
});

test("the HVAC package binds separate sheet executors for both Work routes", () => {
  const root = mkdtempSync(join(tmpdir(), "pe-hvac-assembly-"));
  const state = stateTree(root).directory("host", "assembly");
  try {
    const { sheets } = productExecutors({
      captures: {
        kept: new CaptureKinds({
          db: authorityForState(state, true),
          blobs: makeDesktopBlobStore(root),
          roster: Effect.succeed({ documents: [], sessions: [], complete: true }),
          run: runEffect,
        }),
      },
      files: { firm: unused, home: unused },
    });
    expect(productReads.map(({ key }) => key)).toEqual(
      expect.arrayContaining(["ducts.catalogs", "ducts.roster", "fans.roster"]),
    );
    for (const command of ["sheet.plan", "sheet.apply"] as const) {
      const systems = sheets.get("duct-systems")?.[command];
      const fans = sheets.get("fans")?.[command];
      expect(systems?.key).toBe(command);
      expect(fans?.key).toBe(command);
      expect(systems?.bind).not.toBe(fans?.bind);
    }
  } finally {
    closeSharedPeDb(join(state.path, "pe.db"));
    rmSync(root, { recursive: true, force: true });
  }
});

const freshCommand = "proof.inspect-fresh-assembly";
const contractManifest = {
  name: "@pe/proof-contract",
  exports: { "./product": "./src/product.ts" },
};

test("only generated workspace markers remain in the package manifests", () => {
  for (const file of execFileSync("git", ["ls-files", "--", "*/package.json", "package.json"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .trim()
    .split("\n"))
    expect(
      Object.keys(JSON.parse(readFileSync(join(ROOT, file), "utf8")).pe ?? {}).filter(
        (key) => key !== "generatedProductDependencies",
      ),
      file,
    ).toEqual([]);
});

const fixtureFiles = {
  "contract/package.json": JSON.stringify(contractManifest),
  "contract/src/product.ts": [
    'import { z } from "zod";',
    'import { homeFile, product as declare } from "@pe/host-contracts/agent/product";',
    'import { contract } from "@pe/host-contracts/agent/handle";',
    "export const product = declare({",
    '  id: "proof",',
    '  says: "Fixture tool",',
    '  homes: { standards: homeFile("proof") },',
    "  cells: {},",
    '  readings: { echo: { handle: contract("proof.echo", { input: z.strictObject({ kind: z.literal("proof-reading"), session: z.string(), text: z.string() }), data: z.string(), uses: [] }), sources: [], says: "A proof reading.", load: { resource: true, scope: "session", calls: { "document.temporary.status": { canonicalSession: true } } } } },',
    `  commands: { "${freshCommand}": { says: "Read fixture status", input: z.object({}), needs: "nothing", effect: "query", catalogEffect: "Read", dirties: [], native: [], writes: {} } },`,
    "  routes: {},",
    "  preflights: [],",
    '  guide: { instructions: "Fixture guide.", skills: [] },',
    "});",
  ].join("\n"),
  "host/package.json": JSON.stringify({
    name: "@pe/proof-host",
    exports: { "./product": "./src/product.ts" },
  }),
  "host/src/product.ts": [
    'import { Effect } from "effect";',
    'import { defineRead } from "@pe/host-core/reads";',
    'import { implement } from "@pe/host-internal/product";',
    'import { product } from "@pe/proof-contract/product";',
    "export const host = implement(product, {",
    "  readings: { echo: defineRead(product.readings.echo.handle, ({text}) => Effect.succeed(text)) },",
    `  commands: { "${freshCommand}": () => ({ definition: "fixture executor" }) },`,
    "});",
  ].join("\n"),
  "web/package.json": JSON.stringify({ name: "@pe/proof-web" }),
  "web/route.ts": 'export const module = { data: { key: "proof", address: "/proof" } };',
};

const product = "ts/products/proof/";
const unused = (): never => {
  throw Error("This test reads no home file");
};
function writeAssemblyFixture(root: string, declaration = fixtureFiles["contract/src/product.ts"]) {
  const authored = Object.keys(fixtureFiles).map((path) => product + path);
  function write(file: string, source: string) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
  for (const [file, source] of Object.entries(fixtureFiles))
    write(product + file, file === "contract/src/product.ts" ? declaration : source);
  const assembly = renderProductAssembly(root);
  for (const [file, source] of Object.entries(assembly.outputs)) write(file, source);
  for (const helper of [
    "ts/packages/product-catalog/src/assembly-checks.ts",
    "ts/packages/product-catalog/src/assemble-catalog.ts",
    "ts/packages/product-catalog/src/action-target.ts",
    "ts/packages/product-catalog/src/link-catalog.ts",
    "ts/packages/product-catalog/src/settings-registry.ts",
    "ts/apps/host/src/product-runtime.ts",
  ])
    copyFileSync(join(checkout, helper), join(root, helper));
  return { assembly, authored, write };
}

function loadFixtureModules(root: string, commandTable?: string) {
  const modules = [
    "@pe/host-contracts/agent/semantic-actions",
    "@pe/host-contracts/agent/setting-owners",
    "@pe/host-contracts/agent/pe-api",
    "@pe/host-contracts/agent/product",
    "@pe/host-contracts/agent/handle",
    "@pe/host-contracts/agent/native-output-read",
    "@pe/host-contracts/agent/route-state",
    "@pe/host-contracts/agent/target",
    "@pe/host-contracts/agent/tiered-setting",
    "@pe/host-contracts/agent/feed",
    "@pe/host-contracts/agent/slots",
    "@pe/host-contracts/agent",
    "@pe/host-contracts/catalog",
    "@pe/host-contracts/aperture",
    "@pe/host-contracts/generated",
    "@pe/host-contracts/agent/catalog",
    "@pe/host-contracts/agent/command-axes",
    "@pe/host-contracts/agent/value",
    "@pe/host-contracts/native-homes",
    "@pe/host-contracts/operation-types",
    "@pe/host-contracts/pe-api",
    "effect/http",
    "effect",
  ];
  const jiti = createJiti(import.meta.url, {
    // The production generator loads the catalog in a fresh process after writing the table.
    moduleCache: !commandTable,
    alias: {
      "@pe/host-contracts/agent": fileURLToPath(import.meta.resolve("@pe/host-contracts/agent")),
      ...Object.fromEntries(
        modules.map((name) => [name, fileURLToPath(import.meta.resolve(name))]),
      ),
      zod: createRequire(new URL("../../../apps/web/package.json", import.meta.url)).resolve("zod"),
      "@pe/host-core/reads": join(ROOT, "packages/host-core/src/reads/index.ts"),
      "@pe/host-internal/product": join(ROOT, "packages/host-internal/src/product.ts"),
      "@pe/proof-contract/product": join(root, product, "contract/src/product.ts"),
      "@pe/proof-host/product": join(root, product, "host/src/product.ts"),
      ...(commandTable ? { "./generated/command-axes.generated.ts": commandTable } : {}),
    },
  });
  return { jiti, load: <T>(file: string) => jiti.import<T>(join(root, file)) };
}

test.each([
  ['"host.ops.catalog": {}', "built-in call policy 'host.ops.catalog'"],
  [
    '"document.temporary.status": { admission: "intrinsic" }',
    "intrinsic admission for 'document.temporary.status'",
  ],
])("product assembly refuses %s", async (policy, reason) => {
  const root = mkdtempSync(join(tmpdir(), "pe-product-collision-"));
  try {
    writeAssemblyFixture(
      root,
      fixtureFiles["contract/src/product.ts"].replace(
        /"document.temporary.status": \{ canonicalSession: true \}/,
        policy,
      ),
    );
    await expect(loadFixtureModules(root).load(productAssemblyPaths.actions)).rejects.toThrow(
      `Product @pe/proof-contract cannot declare ${reason}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an authored product folder feeds Host, web and Pea without editing their sources", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-product-assembly-"));
  try {
    const { assembly, authored, write } = writeAssemblyFixture(root);
    console.log("Fixture authored only " + authored.join(", "));
    const { load } = loadFixtureModules(root);
    const actions = await load<typeof import("@pe/product-catalog/actions")>(
      productAssemblyPaths.actions,
    );
    await expect(load(productAssemblyPaths.catalog).then(() => undefined)).rejects.toThrow(
      `Command ${freshCommand} has no declared catalog axes`,
    );
    const table = "ts/packages/host-contracts/src/agent/generated/command-axes.generated.ts";
    write(table, commandTableSource(generateCommandTable(actions.hostActions)));
    const { load: loadWithGeneratedTable } = loadFixtureModules(root, join(root, table));
    const catalog = await loadWithGeneratedTable<typeof import("@pe/product-catalog/catalog")>(
      productAssemblyPaths.catalog,
    );
    const contracts = await load<typeof import("@pe/product-catalog/contracts")>(
      productAssemblyPaths.contracts,
    );
    const guides = await load<{ productGuides: readonly { instructions: string }[] }>(
      productAssemblyPaths.guides,
    );
    const hostExecutors = await load<
      typeof import("../../../apps/host/src/product-executors.generated.ts")
    >(productAssemblyPaths.executors);
    expect(hostExecutors.productReads.map((read) => read.key)).toEqual(["proof.echo"]);
    expect(actions.tools).toHaveProperty("proof");
    expect(actions.commands).toHaveProperty([freshCommand]);
    expect(catalog.linkedCatalog().entries.get(`command:${freshCommand}`)).toMatchObject({
      effect: "Read",
      discovery: { title: freshCommand },
    });
    expect(guides.productGuides).toEqual([{ instructions: "Fixture guide.", skills: [] }]);
    expect(
      hostExecutors.productExecutors({
        captures: {
          kept: new CaptureKinds({
            db: authorityForState(stateTree(root).directory("host", "assembly"), true),
            blobs: makeDesktopBlobStore(root),
            roster: Effect.succeed({ documents: [], sessions: [], complete: true }),
            run: runEffect,
          }),
        },
        files: { firm: unused, home: unused },
      }).executors,
    ).toHaveProperty([freshCommand]);
    const discovery = catalog.linkedCatalog().entries.get("route:reads.value")?.discovery;
    expect(discovery?.description).toContain("A proof reading.");
    expect(discovery?.input).toMatchObject({
      anyOf: expect.arrayContaining([
        expect.objectContaining({
          properties: expect.objectContaining({
            read: expect.objectContaining({ const: "proof.echo" }),
          }),
        }),
      ]),
    });
    expect(catalog.linkedCatalog().entries.get("document.temporary.status")?.call).toEqual({
      canonicalSession: true,
    });
    expect(
      contracts.resourceReadingSchema.parse({
        kind: "proof-reading",
        session: "s",
        text: "fixture",
      }),
    ).toMatchObject({ text: "fixture" });
    expect(assembly.dependencies).toEqual({
      "ts/packages/product-catalog/package.json": ["@pe/proof-contract"],
      "ts/apps/host/package.json": ["@pe/proof-contract", "@pe/proof-host"],
      "ts/apps/web/package.json": ["@pe/proof-contract", "@pe/proof-web"],
    });

    // Both the main product and each additional product require a host source export.
    write(
      product + "contract/package.json",
      JSON.stringify({
        ...contractManifest,
        exports: { ...contractManifest.exports, "./product/other": "./src/product.ts" },
      }),
    );
    expect(() => renderProductAssembly(root)).toThrow(
      "Product other: ./product/other needs a contract and host source export",
    );
    write(product + "contract/package.json", JSON.stringify(contractManifest));
    rmSync(join(root, product, "host/src/product.ts"));
    expect(() => renderProductAssembly(root)).toThrow(
      "./product needs a contract and host source export",
    );
  } finally {
    closeSharedPeDb(join(stateTree(root).directory("host", "assembly").path, "pe.db"));
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
