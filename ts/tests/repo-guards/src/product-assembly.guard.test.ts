import { stateTree } from "@pe/host-contracts/node/service-identity";
import { Context, Effect } from "effect";
import { createJiti } from "jiti";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { gateStages } from "../../../scripts/gate.ts";
import {
  productExecutors,
  productReads,
} from "../../../apps/host/src/product-executors.generated.ts";
import {
  citedFile,
  documentDecisions,
  type DecisionServices,
} from "../../../apps/host/src/decisions-verbs.ts";
import { authorityForState } from "../../../apps/host/src/local/authority-db.ts";
import { makeDesktopBlobStore } from "../../../apps/host/src/local/blob-store.ts";
import { jsonFiles } from "../../../packages/host-internal/src/settings-files.ts";
import { CaptureKinds } from "../../../packages/host-internal/src/kept-captures.ts";
import { closeSharedPeDb } from "../../../packages/host-internal/src/sqlite/pe-db.ts";
import { runEffect } from "../../../packages/host-internal/src/tests/effect-test.ts";
import {
  commandTableSource,
  generateCommandTable,
} from "../../../packages/product-catalog/scripts/command-axes.ts";
import {
  discoverProductAssembly,
  productAssemblyPaths,
  productDependencyChanges,
  renderProductAssembly,
} from "../../../packages/product-catalog/scripts/product-assembly.ts";

const ROOT = resolve(import.meta.dirname, "../../..");

const checkout = resolve(ROOT, "..");
const services = Context.empty() as DecisionServices;
const decisions = documentDecisions(services);
const cited = (root: string) => citedFile(services, makeDesktopBlobStore(root));

test("the fast gate checks each product workspace directly", () => {
  const { rows } = discoverProductAssembly(checkout);
  const stages = gateStages(true).map((stage) => stage.name);
  for (const { id, name } of rows) {
    expect(name).toBe(`@pe/${id}`);
    expect(stages).toContain(`types products/${id}`);
  }
});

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
      decisions,
      cited: cited(root),
      jsonFiles,
      captures: {
        kept: new CaptureKinds({
          db: authorityForState(state, true),
          blobs: makeDesktopBlobStore(root),
          roster: Effect.succeed({ documents: [], sessions: [], complete: true }),
          run: runEffect,
        }),
      },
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
const productManifest = {
  name: "@pe/proof",
  exports: { "./product": "./contract/src/product.ts", "./host/product": "./host/src/product.ts" },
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
  "package.json": JSON.stringify(productManifest),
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
  "host/src/product.ts": [
    'import { Effect } from "effect";',
    'import { HttpRouter, HttpServerResponse } from "effect/http";',
    'import { defineRead } from "@pe/host-core/reads";',
    'import { implement, ProductHostPort } from "@pe/host-internal/product";',
    'import { product } from "@pe/proof/product";',
    "export const host = implement(product, {",
    "  readings: { echo: defineRead(product.readings.echo.handle, ({text}) => Effect.succeed(text)) },",
    `  commands: { "${freshCommand}": () => ({ definition: "fixture executor" }) },`,
    "  routes: HttpRouter.use((router) =>",
    "    Effect.gen(function* () {",
    "      const host = yield* ProductHostPort;",
    '      yield* host.mount("public", "GET", "/pe/proof/health", HttpServerResponse.jsonUnsafe({ ok: true })).pipe(Effect.provideService(HttpRouter.HttpRouter, router));',
    "    }),",
    "  ),",
    "});",
  ].join("\n"),
  "SKILL.md": [
    "---",
    "name: proof-skill",
    "description: Co-located fixture skill",
    "---",
    "# Proof Skill",
  ].join("\n"),
  "web/route.ts": 'export const module = { data: { key: "proof", address: "/proof" } };',
};

const product = "ts/products/proof/";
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

function fixtureRoot() {
  const parent = join(ROOT, "apps/host/.artifacts");
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, "pe-product-"));
}

function loadFixtureModules(root: string, commandTable?: string) {
  const jiti = createJiti(import.meta.url, {
    moduleCache: !commandTable,
    alias: {
      "@pe/proof/product": join(root, product, "contract/src/product.ts"),
      "@pe/proof/host/product": join(root, product, "host/src/product.ts"),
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
  const root = fixtureRoot();
  try {
    writeAssemblyFixture(
      root,
      fixtureFiles["contract/src/product.ts"].replace(
        /"document.temporary.status": \{ canonicalSession: true \}/,
        policy,
      ),
    );
    await expect(loadFixtureModules(root).load(productAssemblyPaths.actions)).rejects.toThrow(
      `Product @pe/proof cannot declare ${reason}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an authored product folder feeds Host, web and Pea without editing their sources", async () => {
  const root = fixtureRoot();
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
    const guides = await load<{
      productGuides: readonly { instructions: string }[];
      discoveredSkills: readonly { name: string; content: string }[];
    }>(productAssemblyPaths.guides);
    const hostExecutors = await load<
      typeof import("../../../apps/host/src/product-executors.generated.ts")
    >(productAssemblyPaths.executors);
    expect(hostExecutors.productReads.map((read) => read.key)).toEqual(["proof.echo"]);
    expect(hostExecutors.productRoutes).toBeDefined();
    expect(actions.tools).toHaveProperty("proof");
    expect(actions.commands).toHaveProperty([freshCommand]);
    expect(catalog.linkedCatalog().entries.get(`command:${freshCommand}`)).toMatchObject({
      effect: "Read",
      discovery: { title: freshCommand },
    });
    expect(guides.productGuides).toEqual([{ instructions: "Fixture guide.", skills: [] }]);
    expect(guides.discoveredSkills).toEqual([
      expect.objectContaining({
        name: "proof-skill",
        content: expect.stringContaining("# Proof Skill"),
      }),
    ]);
    expect(
      hostExecutors.productExecutors({
        decisions,
        cited: cited(root),
        jsonFiles,
        captures: {
          kept: new CaptureKinds({
            db: authorityForState(stateTree(root).directory("host", "assembly"), true),
            blobs: makeDesktopBlobStore(root),
            roster: Effect.succeed({ documents: [], sessions: [], complete: true }),
            run: runEffect,
          }),
        },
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
      "ts/packages/product-catalog/package.json": ["@pe/proof"],
      "ts/apps/host/package.json": ["@pe/proof"],
      "ts/apps/web/package.json": ["@pe/proof"],
    });

    write(
      product + "package.json",
      JSON.stringify({
        ...productManifest,
        exports: { ...productManifest.exports, "./product/other": "./contract/src/product.ts" },
      }),
    );
    expect(() => renderProductAssembly(root)).toThrow(
      "Product other: ./product/other needs a contract and host source export",
    );
    write(product + "package.json", JSON.stringify(productManifest));
    rmSync(join(root, product, "host/src/product.ts"));
    expect(() => renderProductAssembly(root)).toThrow(
      "./product needs a contract and host source export",
    );
  } finally {
    closeSharedPeDb(join(stateTree(root).directory("host", "assembly").path, "pe.db"));
    rmSync(root, { recursive: true, force: true });
  }
});
