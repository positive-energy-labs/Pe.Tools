/**
 * Mechanical import, layer, route, and AST boundary rules enforced natively by oxlint.
 * Replaces redundant Vitest regex/AST guard suites with instant per-edit lint checks.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { extname, join, posix, resolve } from "node:path";

const TS_ROOT = resolve(import.meta.dirname, "..").replaceAll("\\", "/");
const WEB_KEY = "apps/web/src/";
const WEB_KERNEL_KEY = "packages/web-kernel/src/";

const normalizePath = (filename, rootOverride) => {
  const base = (rootOverride ?? TS_ROOT).replaceAll("\\", "/").replace(/\/+$/, "");
  const slash = filename.replaceAll("\\", "/");
  return slash.startsWith(base + "/") ? slash.slice(base.length + 1) : slash;
};

const ROOT_SCHEMA = [
  {
    type: "object",
    properties: { root: { type: "string" } },
    additionalProperties: false,
  },
];

// Discover product packages and route folders once at plugin load time.
function loadProductPackages() {
  const productsDir = join(TS_ROOT, "products");
  if (!existsSync(productsDir)) return [];
  const out = [];
  for (const product of readdirSync(productsDir, { withFileTypes: true })) {
    if (!product.isDirectory()) continue;
    for (const layer of readdirSync(join(productsDir, product.name), { withFileTypes: true })) {
      if (!layer.isDirectory()) continue;
      const key = `products/${product.name}/${layer.name}`;
      const manifest = join(TS_ROOT, key, "package.json");
      if (!existsSync(manifest)) continue;
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      out.push({
        key,
        product: product.name,
        layer: layer.name,
        name: pkg.name,
        exports: pkg.exports ?? {},
      });
    }
  }
  return out;
}

function loadRouteFolders() {
  const routes = new Set();
  const webSrc = join(TS_ROOT, "apps/web/src");
  if (existsSync(webSrc)) {
    for (const entry of readdirSync(webSrc, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        entry.name === "design-system" ||
        entry.name === "scene" ||
        entry.name === "route"
      )
        continue;
      if (
        existsSync(join(webSrc, entry.name, "route.ts")) ||
        existsSync(join(webSrc, entry.name, "host.ts")) ||
        existsSync(join(webSrc, entry.name, "contract.ts"))
      ) {
        routes.add(entry.name);
      }
      const subRoutes = join(webSrc, entry.name, "routes");
      if (existsSync(subRoutes)) {
        for (const sub of readdirSync(subRoutes, { withFileTypes: true })) {
          if (sub.isDirectory() && existsSync(join(subRoutes, sub.name, "route.ts"))) {
            routes.add(`${entry.name}/routes/${sub.name}`);
          }
        }
      }
    }
  }
  const productsDir = join(TS_ROOT, "products");
  if (existsSync(productsDir)) {
    for (const product of readdirSync(productsDir, { withFileTypes: true })) {
      if (!product.isDirectory()) continue;
      const webDir = join(productsDir, product.name, "web");
      if (existsSync(join(webDir, "package.json"))) routes.add(`products/${product.name}/web`);
    }
  }
  return routes;
}

const PRODUCT_PACKAGES = loadProductPackages();
const PRODUCT_NAMES = new Set(PRODUCT_PACKAGES.map((p) => p.name));
const ROUTE_FOLDERS = loadRouteFolders();

const isTestOrFixture = (file) =>
  /\.(?:test|spec|test-support|fixture)\.|\/(?:tests?|__tests__|fixtures?|journeys)\//.test(file);

const isNeutralFile = (file) => /(?:^|\/)(?:[^/]+\.)?neutral\.ts$/.test(file);

const isRouteFile = (file) =>
  /^(?:apps\/web\/src\/(?:[^/]+|[^/]+\/routes\/[^/]+)|products\/[^/]+\/web(?:\/routes\/[^/]+)?)\/route\.ts$/.test(
    file,
  );

const folderOfWebFile = (relWebOrProduct) => {
  const parts = relWebOrProduct.split("/");
  if (parts[0] === "products") return parts.slice(0, 3).join("/");
  if (parts.length === 1) return ".";
  return parts[1] === "routes" && parts.length > 2 ? parts.slice(0, 3).join("/") : parts[0];
};

const toWebKey = (file) =>
  file.startsWith(WEB_KEY)
    ? file.slice(WEB_KEY.length)
    : file.startsWith("products/")
      ? file
      : null;

const resolveWebTarget = (file, spec) => {
  if (/^[#@]\//.test(spec)) return spec.slice(2).replace(/\.[cm]?[jt]sx?$/, "");
  if (!spec.startsWith(".")) return null;
  const full = posix.join(posix.dirname(file), spec);
  const key = full.startsWith(WEB_KEY)
    ? full.slice(WEB_KEY.length)
    : full.startsWith("products/")
      ? full
      : null;
  return key?.replace(/\.[cm]?[jt]sx?$/, "") ?? null;
};

const isTypeOnlyImport = (node) => {
  if (node.importKind === "type") return true;
  if (
    node.specifiers?.length > 0 &&
    node.specifiers.every((s) => s.type === "ImportSpecifier" && s.importKind === "type")
  )
    return true;
  return false;
};

const isTypeOnlyExport = (node) => {
  if (node.exportKind === "type") return true;
  if (
    node.specifiers?.length > 0 &&
    node.specifiers.every((s) => s.type === "ExportSpecifier" && s.exportKind === "type")
  )
    return true;
  return false;
};

const getImportedName = (spec) =>
  spec.imported?.type === "Identifier"
    ? spec.imported.name
    : spec.imported?.type === "Literal"
      ? String(spec.imported.value)
      : undefined;

const literalString = (node) => {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value?.cooked ?? undefined;
  return undefined;
};

// Helper to visit all module specifiers in a file.
function visitModuleSpecifiers(onSpec) {
  return {
    ImportDeclaration(node) {
      const spec = literalString(node.source);
      if (spec !== undefined)
        onSpec({ node, spec, kind: "import", typeOnly: isTypeOnlyImport(node) });
    },
    ExportNamedDeclaration(node) {
      const spec = literalString(node.source);
      if (spec !== undefined)
        onSpec({ node, spec, kind: "export", typeOnly: isTypeOnlyExport(node) });
    },
    ExportAllDeclaration(node) {
      const spec = literalString(node.source);
      if (spec !== undefined)
        onSpec({ node, spec, kind: "export", typeOnly: node.exportKind === "type" });
    },
    ImportExpression(node) {
      const spec = literalString(node.source);
      if (spec !== undefined) onSpec({ node, spec, kind: "dynamic", typeOnly: false });
    },
    TSImportType(node) {
      const spec = literalString(node.argument?.literal ?? node.parameter?.literal);
      if (spec !== undefined) onSpec({ node, spec, kind: "type-import", typeOnly: true });
    },
    CallExpression(node) {
      if (node.callee.type === "Identifier" && node.callee.name === "require") {
        const spec = literalString(node.arguments[0]);
        if (spec !== undefined) onSpec({ node, spec, kind: "require", typeOnly: false });
      }
    },
  };
}

const PRODUCT_PATH_MODULES = new Set([
  "packages/host-contracts/src/node/product-paths.ts",
  "packages/host-contracts/src/node/service-identity.ts",
  "apps/host/src/acquisition.ts",
  "apps/host/src/machine.ts",
  "apps/host/src/product-paths.ts",
]);

const LOWER_PACKAGES = new Set(["host-contracts", "runtime", "ui"]);

const HOST_DOOR_INFRASTRUCTURE = new Set([
  "apps/web/src/host/catalog-client.ts",
  "apps/web/src/host/client.ts",
  "apps/web/src/host/pe-client.ts",
  "apps/web/src/host/install.ts",
  "apps/web/src/host/machine.ts",
  "apps/web/src/host/measured-parse.ts",
  "apps/web/src/navigation/navigation-client.ts",
  "apps/web/src/scene/artifact.ts",
  "apps/web/src/scene/scene-data.ts",
  "apps/web/src/frame/host-call.ts",
  "apps/web/src/work/history.ts",
  "apps/web/src/host/environment-state.ts",
  "apps/web/src/work/use-command.ts",
  "packages/web-kernel/src/revit/observation.tsx",
]);

const CHROME_NAMES = new Set(["Pane", "Split"]);
const PANE_MODULE = /(^|\/)pane(\.tsx?)?$/;
const DUCTS_COMPOSITION_FILES = new Set([
  "products/duct-systems/web/src/screen/screen.tsx",
  "products/duct-systems/web/src/screen/picture.tsx",
  "products/fans/web/src/calc/picture.tsx",
  "products/fans/web/src/mount.tsx",
  "products/fans/web/src/picture.tsx",
]);
const DUCTS_FORBIDDEN_TAGS = new Set(["Pane", "PaneSplit", "Halves", "TeachingLayoutView"]);
const ROUTE_HOST_DOORS = new Set(["peClient", "callOp", "callCompose", "callHostRpc", "hostFetch"]);
const INERT_ACTION_CLIENT_EXPORTS = new Set([
  "actionResult",
  "bindActionObserver",
  "inspectRetainedActions",
  "DetachedAction",
]);

const K1_CALL_ENTRY_FILES = new Set([
  "apps/host/src/call-route.ts",
  "products/ducts/host/src/action-runtime.ts",
  "apps/host/src/work-write-boundary.ts",
]);
const SNAPSHOT_SLOT_EXEMPT = new Set([
  "products/ducts/contract/src/system-work.ts",
  "products/ducts/host/src/ducts-inputs.ts",
]);

const importBoundariesRule = {
  meta: {
    type: "problem",
    schema: ROOT_SCHEMA,
    docs: {
      description: "Enforce Pe.Tools package, workspace, and dependency-direction boundaries.",
    },
    messages: {
      forbidden: "{{message}}",
    },
  },
  create(context) {
    const file = normalizePath(context.filename, context.options[0]?.root);
    const report = (node, message) =>
      context.report({ node, messageId: "forbidden", data: { message } });
    const neutral = isNeutralFile(file);
    const routeMod = isRouteFile(file);
    const prodFile = !isTestOrFixture(file);
    const pkgMatch = /^packages\/([^/]+)\//.exec(file);
    const pkgName = pkgMatch?.[1];
    const inLowerPkgSrc =
      pkgName && LOWER_PACKAGES.has(pkgName) && file.startsWith(`packages/${pkgName}/src/`);
    const inSharedPkg = pkgName && pkgName !== "mcps";
    const inProducts = file.startsWith("products/");
    const inHostSrc = file.startsWith("apps/host/src/");
    const uiSdkBindings = new Set();

    const visitors = visitModuleSpecifiers(({ node, spec, kind, typeOnly }) => {
      // 2. No @tanstack/react-query anywhere in ts/
      if (spec === "@tanstack/react-query" || spec.startsWith("@tanstack/react-query/")) {
        report(node, "@tanstack/react-query is retired; do not import it.");
      }

      // 2b. No retired UI kits (@pe/kit, @base-ui/*, @radix-ui/*) anywhere in ts/
      if (
        spec === "@pe/kit" ||
        spec.startsWith("@pe/kit/") ||
        spec.startsWith("@base-ui/") ||
        spec.startsWith("@radix-ui/")
      ) {
        report(node, `"${spec}" is retired; build on @pe/ui instead.`);
      }

      // 2c. Facade rule (ADR 0070): @ui-sdk/* may only be imported inside packages/ui/,
      //     and createHistory from @ui-sdk/* is forbidden everywhere (Host Work owns undo/redo).
      if (spec.startsWith("@ui-sdk/")) {
        if (!file.startsWith("packages/ui/")) {
          report(
            node,
            `"${spec}" is private to @pe/ui; import tactile controls from @pe/ui/tactile instead.`,
          );
        }
        if (spec === "@ui-sdk/core/history" || spec === "@ui-sdk/react/history") {
          report(node, `"${spec}" is forbidden; Host Work owns undo/redo across the repo.`);
        }
        if (kind === "dynamic" || kind === "require") {
          report(
            node,
            `Dynamic/require import of "${spec}" is forbidden; use static named imports inside @pe/ui.`,
          );
        }
        if (kind === "export" && node.type === "ExportAllDeclaration") {
          report(
            node,
            `Re-exporting all of "${spec}" is forbidden; use explicit named exports (createHistory is banned).`,
          );
        }
        if (kind === "import" && node.specifiers?.length) {
          for (const s of node.specifiers) {
            if (s.type === "ImportNamespaceSpecifier" || s.type === "ImportDefaultSpecifier") {
              if (s.local?.name) uiSdkBindings.add(s.local.name);
              if (spec === "@ui-sdk/core" || spec.startsWith("@ui-sdk/core/")) {
                report(
                  node,
                  `Namespace/default import of "${spec}" is forbidden; use named imports only (createHistory is banned).`,
                );
              }
            } else if (s.type === "ImportSpecifier" && s.local?.name) {
              uiSdkBindings.add(s.local.name);
            }
          }
        }
        const importsCreateHistory =
          (kind === "import" || kind === "export") &&
          node.specifiers?.some((s) => {
            if (s.type === "ImportSpecifier") return getImportedName(s) === "createHistory";
            if (s.type === "ExportSpecifier") {
              const localName =
                s.local?.type === "Identifier"
                  ? s.local.name
                  : s.local?.type === "Literal"
                    ? String(s.local.value)
                    : undefined;
              return localName === "createHistory";
            }
            return false;
          });
        if (importsCreateHistory) {
          report(
            node,
            `createHistory from "${spec}" is forbidden; Host Work owns undo/redo across the repo.`,
          );
        }
      }

      // 3. One hotkey door: only @pe/ui's key modules (write's `useKeys`, list's keys) import it
      if (
        !file.startsWith("packages/ui/src/") &&
        (spec === "@tanstack/react-hotkeys" || spec.startsWith("@tanstack/react-hotkeys/"))
      ) {
        report(
          node,
          "Bind keys through useKeys from @pe/ui/write instead of @tanstack/react-hotkeys.",
        );
      }

      // 4. Production files cannot import test/spec files
      if (prodFile && /\.(?:test|spec)(?:\.[cm]?[jt]sx?)?$/.test(spec)) {
        report(node, `Production file cannot import test module "${spec}".`);
      }

      // 5. Product path modules cannot import ambient node:path / path
      if (PRODUCT_PATH_MODULES.has(file) && (spec === "node:path" || spec === "path")) {
        report(node, `${file} must use shared path rules instead of "${spec}".`);
      }

      // 6. Generated catalog modules compose product declarations. Shared packages cannot depend on MCP.
      if (inSharedPkg) {
        const normalized = spec.startsWith(".") ? posix.join(posix.dirname(file), spec) : spec;
        const pkgRoot = spec
          .split("/")
          .slice(0, spec.startsWith("@") ? 2 : 1)
          .join("/");
        const catalogDeclaration =
          /^packages\/product-catalog\/src\/(?:product-[a-z]+|guides)\.generated\.ts$/.test(file) &&
          PRODUCT_PACKAGES.some(
            ({ layer, name }) => layer === "contract" && spec === name + "/product",
          );
        const importsProduct =
          PRODUCT_NAMES.has(pkgRoot) ||
          normalized === "products" ||
          normalized.startsWith("products/");
        if (
          (importsProduct && !catalogDeclaration) ||
          pkgRoot === "@pe/mcps" ||
          normalized === "packages/mcps" ||
          normalized.startsWith("packages/mcps/")
        ) {
          report(
            node,
            `Shared package "${pkgName}" cannot import product or MCP module "${spec}".`,
          );
        }
      }

      // 7. Products cannot import apps
      if (inProducts) {
        const normalized = spec.startsWith(".") ? posix.join(posix.dirname(file), spec) : spec;
        if (
          /^@pe\/(?:host|web)(?:\/|$)/.test(spec) ||
          normalized === "apps" ||
          normalized.startsWith("apps/")
        ) {
          report(node, `Product code cannot import app module "${spec}".`);
        }
      }

      // 8. Lower packages direction (host-contracts, runtime, ui)
      if (inLowerPkgSrc) {
        const forbidden =
          /^@pe\/(?:mcps|product-catalog|host|web)(?:\/|$)/.test(spec) ||
          /(?:^|\/)apps\/(?:host|web)(?:\/|$)/.test(spec) ||
          /(?:^|\/)(?:mcps|product-catalog)(?:\/|$)/.test(spec) ||
          (pkgName !== "runtime" &&
            (/^@pe\/runtime(?:\/|$)/.test(spec) || /(?:^|\/)runtime(?:\/|$)/.test(spec)));
        if (forbidden) {
          report(node, `Lower package "${pkgName}" cannot depend on "${spec}".`);
        }
      }

      // Portable contracts and assembled registries cannot pull Node adapters into their graphs.
      const contractSource = "packages/host-contracts/src/";
      const catalogSource = "packages/product-catalog/src/";
      const portable =
        (file.startsWith(contractSource) && !file.startsWith(contractSource + "node/")) ||
        (file.startsWith(catalogSource) &&
          !file.startsWith(catalogSource + "node/") &&
          !file.startsWith(catalogSource + "client/"));
      if (portable) {
        const target = spec.startsWith(".") ? posix.join(posix.dirname(file), spec) : spec;
        if (
          isBuiltin(spec) ||
          /^@pe\/(?:host-contracts|product-catalog)\/node\//.test(target) ||
          target.startsWith(contractSource + "node/") ||
          target.startsWith(catalogSource + "node/")
        )
          report(node, `Portable module "${file}" cannot import Node module "${spec}".`);
      }

      // 9. host-contracts/agent leaf & ducts-domain boundary
      if (
        file === "packages/host-contracts/src/agent/families-progress.ts" &&
        spec.startsWith(".")
      ) {
        report(node, "families-progress.ts must remain a leaf with no relative imports.");
      }
      if (
        file.startsWith("packages/host-contracts/src/agent/") &&
        spec.startsWith("@pe/ducts-domain")
      ) {
        report(node, "@pe/host-contracts/agent cannot import @pe/ducts-domain.");
      }
      if (
        file.startsWith("packages/host-contracts/src/") &&
        !file.startsWith("packages/host-contracts/src/agent/")
      ) {
        const normalized = spec.startsWith(".") ? posix.join(posix.dirname(file), spec) : spec;
        if (
          spec === "@pe/host-contracts/agent" ||
          spec.startsWith("@pe/host-contracts/agent/") ||
          normalized === "packages/host-contracts/src/agent" ||
          normalized.startsWith("packages/host-contracts/src/agent/")
        ) {
          report(
            node,
            `Root host-contracts module cannot import agent contract "${spec}" (dependency is agent -> host-contracts only).`,
          );
        }
      }

      // 10. Host obtains invocation scope and runtime capabilities below MCP
      if (inHostSrc && (/^@pe\/mcps(?:\/|$)/.test(spec) || spec.includes("packages/mcps/"))) {
        const badPath = /invocation-context|\/context$/.test(spec);
        const badName =
          kind === "import" &&
          node.specifiers?.some((s) =>
            ["PeaRuntimeCapabilities", "InvocationContext", "RequestPrincipal"].includes(
              getImportedName(s) ?? "",
            ),
          );
        if (badPath || badName) {
          report(
            node,
            `Host must obtain invocation scope/capabilities below MCP (disallowed: "${spec}").`,
          );
        }
      }

      // 11. Route modules never eagerly import fixture payloads or ?raw
      if (
        routeMod &&
        (kind === "import" || kind === "export") &&
        /fixture|seeds|[?]raw/.test(spec)
      ) {
        report(node, `Route module cannot eagerly import fixture/seed/raw payload "${spec}".`);
      }

      // 12. Neutral modules: explicit extensions + no React/styles/host runtime
      visitors.MemberExpression = (node) => {
        if (uiSdkBindings.size === 0) return;
        if (node.object?.type !== "Identifier" || !uiSdkBindings.has(node.object.name)) return;
        const propName = !node.computed
          ? node.property?.type === "Identifier"
            ? node.property.name
            : undefined
          : literalString(node.property);
        if (propName === "createHistory") {
          report(
            node,
            "createHistory from @ui-sdk/* is forbidden; Host Work owns undo/redo across the repo.",
          );
        }
      };

      if (neutral) {
        if (spec.startsWith(".") && !extname(spec)) {
          report(
            node,
            `Neutral module relative import "${spec}" must include an explicit extension.`,
          );
        }
        if (!typeOnly) {
          const resolved = spec.startsWith(".") ? posix.join(posix.dirname(file), spec) : spec;
          if (
            /^(?:react(?:-dom)?(?:\/|$)|@tanstack\/react-)|\.(?:css|scss|less)$/.test(spec) ||
            resolved.endsWith("apps/web/src/host/runtime.ts") ||
            resolved.endsWith("apps/web/src/host/runtime")
          ) {
            report(node, `Neutral module cannot have runtime import "${spec}".`);
          }
        }
      }
    });

    visitors.MemberExpression = (node) => {
      if (uiSdkBindings.size === 0) return;
      if (node.object?.type !== "Identifier" || !uiSdkBindings.has(node.object.name)) return;
      const propName = !node.computed
        ? node.property?.type === "Identifier"
          ? node.property.name
          : undefined
        : literalString(node.property);
      if (propName === "createHistory") {
        report(
          node,
          "createHistory from @ui-sdk/* is forbidden; Host Work owns undo/redo across the repo.",
        );
      }
    };

    if (neutral) {
      visitors.JSXElement = (node) => report(node, "Neutral module cannot contain JSX.");
      visitors.JSXFragment = (node) => report(node, "Neutral module cannot contain JSX.");
    }
    return visitors;
  },
};

const productLayersRule = {
  meta: {
    type: "problem",
    schema: ROOT_SCHEMA,
    docs: { description: "Enforce product layer direction and export boundaries." },
    messages: {
      violation: "Product layer boundary violation: {{from}} -> {{spec}}",
    },
  },
  create(context) {
    const file = normalizePath(context.filename, context.options[0]?.root);
    const from = PRODUCT_PACKAGES.find((pkg) => file.startsWith(pkg.key + "/"));
    if (!from) return {};

    return visitModuleSpecifiers(({ node, spec }) => {
      const named = PRODUCT_PACKAGES.find(
        (pkg) => spec === pkg.name || spec.startsWith(pkg.name + "/"),
      );
      const relPath = spec.startsWith(".") ? posix.join(posix.dirname(file), spec) : null;
      const to = named ?? PRODUCT_PACKAGES.find((pkg) => relPath?.startsWith(pkg.key + "/"));
      if (!to) return;
      const subpath = named
        ? spec === named.name
          ? "."
          : "." + spec.slice(named.name.length)
        : null;
      const declared = subpath !== null && Object.hasOwn(to.exports, subpath);
      const downward =
        to.layer === "contract" ||
        to.layer === from.layer ||
        (to.layer === "domain" && (from.layer === "web" || from.layer === "host"));
      const forbidden =
        !downward ||
        (from.product === "ducts" && to.product !== "ducts" && to.layer !== "contract");
      const crossProduct = from.product !== to.product;
      const allowed = to.layer === "contract" || (to.product === "ducts" && downward);
      if (forbidden || (named && !declared) || (crossProduct && (!allowed || !declared))) {
        context.report({ node, messageId: "violation", data: { from: file, spec } });
      }
    });
  },
};

const routeBoundariesRule = {
  meta: {
    type: "problem",
    schema: ROOT_SCHEMA,
    docs: {
      description:
        "Enforce web route closure, chrome isolation, host door, stream, and selection boundaries.",
    },
    messages: {
      violation: "{{message}}",
    },
  },
  create(context) {
    const file = normalizePath(context.filename, context.options[0]?.root);
    const inWeb = file.startsWith(WEB_KEY);
    const inWebKernel = file.startsWith(WEB_KERNEL_KEY);
    const inProductWeb = /^products\/[^/]+\/web\//.test(file);
    if (!inWeb && !inWebKernel && !inProductWeb) return {};
    if (isTestOrFixture(file) || file.endsWith(".d.ts") || /(?:^|\/)test-setup\.ts$/.test(file))
      return {};

    const report = (node, message) =>
      context.report({ node, messageId: "violation", data: { message } });
    const webKey = toWebKey(file);
    const fromFolder = webKey ? folderOfWebFile(webKey) : null;
    const isDesignSystem =
      fromFolder === "design-system" || file.startsWith("apps/web/src/routes/design-system");
    const ownRouteFolder = /^apps\/web\/src\/routes\/([^/._]+)\.tsx$/.exec(file)?.[1] ?? null;
    const inRouteFolder = Boolean(fromFolder && !isDesignSystem && ROUTE_FOLDERS.has(fromFolder));
    const checkHostDoor =
      (inWeb || inWebKernel) && !isDesignSystem && !HOST_DOOR_INFRASTRUCTURE.has(file);
    const checkSelection =
      inWeb &&
      !isDesignSystem &&
      file.endsWith(".tsx") &&
      !/^apps\/web\/src\/(?:host|navigation|scene)\//.test(file);
    const checkRawTransport = inWeb && file !== "apps/web/src/host/catalog-client.ts";
    const checkDuctsComposition = DUCTS_COMPOSITION_FILES.has(file);

    const specVisitors = visitModuleSpecifiers(({ node, spec, kind }) => {
      // 1. Route chrome imports (ADR 0035 rule 5)
      if (inRouteFolder && kind === "import") {
        if (PANE_MODULE.test(spec)) {
          const taken = (node.specifiers ?? [])
            .map((s) => (s.type === "ImportSpecifier" ? getImportedName(s) : s.local?.name))
            .filter((name) => name && CHROME_NAMES.has(name));
          if (taken.length) {
            report(
              node,
              `Route module cannot import chrome (${taken.join(", ")}) from "${spec}"; return a Body and let the route file compose panes.`,
            );
          }
        }
      }

      // 2. Route closure (D1): no route->route or shared->route imports
      if ((inWeb || inProductWeb) && !isDesignSystem && fromFolder) {
        const to = resolveWebTarget(file, spec);
        if (to !== null) {
          const targetFolder = folderOfWebFile(to);
          const isOwnRouteFile =
            fromFolder === "routes" && file === `apps/web/src/routes/${targetFolder}.tsx`;
          if (
            targetFolder !== fromFolder &&
            // A plain file route (ADR 0067) is its own route folder's mount: `routes/ops.tsx` draws `ops/`.
            targetFolder !== ownRouteFolder &&
            !isOwnRouteFile &&
            targetFolder !== "design-system" &&
            ROUTE_FOLDERS.has(targetFolder)
          ) {
            report(
              node,
              `Route closure violation: "${file}" cannot import route folder "${targetFolder}" ("${spec}").`,
            );
          }
        }
        if (inRouteFolder && kind === "import") {
          for (const s of node.specifiers ?? []) {
            const imported = s.type === "ImportSpecifier" ? getImportedName(s) : undefined;
            if (imported && ROUTE_HOST_DOORS.has(imported)) {
              report(node, `Route module cannot import host door "${imported}".`);
            }
          }
        }
      }

      // 3. Host door (ADR 0026)
      if (checkHostDoor) {
        const resolved = spec.startsWith("#/")
          ? WEB_KEY + spec.slice(2)
          : spec.startsWith(".")
            ? posix.join(posix.dirname(file), spec)
            : spec;
        const clean = resolved.replace(/\.[cm]?[jt]sx?$/, "");
        if (clean === "apps/web/src/host/client") {
          report(node, `ADR 0026: bypass of kernel host door via "${spec}".`);
        } else if (
          clean === "packages/product-catalog/src/client/action-client" ||
          clean === "@pe/product-catalog/client/actions"
        ) {
          const named =
            kind === "import" && node.specifiers?.every((s) => s.type === "ImportSpecifier");
          const bad =
            !named ||
            node.specifiers.some((s) => {
              const name = getImportedName(s);
              // The root route supplies the action client to ElementActionSubmission.
              return (
                !INERT_ACTION_CLIENT_EXPORTS.has(name ?? "") &&
                !(file === "apps/web/src/routes/__root.tsx" && name === "submitAction")
              );
            });
          if (bad)
            report(node, `ADR 0026: bypass of kernel host door via action-client "${spec}".`);
        } else if (kind === "import") {
          const hasDoorName = node.specifiers?.some((s) =>
            ["callHostRpc", "hostFetch"].includes(getImportedName(s) ?? ""),
          );
          const isNamespace = node.specifiers?.some((s) => s.type === "ImportNamespaceSpecifier");
          if (
            hasDoorName ||
            (isNamespace &&
              (clean === "packages/web-kernel/src/host/runtime" ||
                clean === "@pe/web-kernel/host/runtime"))
          ) {
            report(node, `ADR 0026: bypass of kernel host door via "${spec}".`);
          }
        }
      }
    });

    const insideClass = (node, className) => {
      for (let cur = node.parent; cur; cur = cur.parent) {
        if (
          (cur.type === "ClassDeclaration" || cur.type === "ClassExpression") &&
          cur.id?.name === className
        )
          return true;
      }
      return false;
    };

    const insideType = (node) => {
      for (let cur = node.parent; cur; cur = cur.parent) {
        if (
          cur.type.startsWith("TS") &&
          cur.type !== "TSAsExpression" &&
          cur.type !== "TSNonNullExpression"
        )
          return true;
      }
      return false;
    };

    return {
      ...specVisitors,
      CallExpression(node) {
        specVisitors.CallExpression(node);
        // Route closure rule 3: no route calls host doors or fetch(
        if (inRouteFolder) {
          const callee = node.callee;
          const name =
            callee.type === "Identifier"
              ? callee.name
              : callee.type === "MemberExpression" &&
                  !callee.computed &&
                  callee.property.type === "Identifier"
                ? callee.property.name
                : null;
          if (
            name &&
            (ROUTE_HOST_DOORS.has(name) || (name === "fetch" && callee.type === "Identifier"))
          ) {
            report(node, `Route module cannot call host door "${name}".`);
          }
        }
        // One AtomRegistry.make( in apps/web/src/state/atom-registry.ts
        if (
          inWeb &&
          file !== "apps/web/src/state/atom-registry.ts" &&
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.object.type === "Identifier" &&
          node.callee.object.name === "AtomRegistry" &&
          node.callee.property.type === "Identifier" &&
          node.callee.property.name === "make"
        ) {
          report(node, "AtomRegistry.make() belongs only in apps/web/src/state/atom-registry.ts.");
        }
      },
      Identifier(node) {
        // Raw JSON transport
        if (checkRawTransport && (node.name === "requestJson" || node.name === "jsonSource")) {
          if (
            node.parent?.type === "Property" &&
            node.parent.key === node &&
            !node.parent.computed &&
            !node.parent.shorthand
          )
            return;
          report(node, `Web callers cannot use raw JSON transport "${node.name}".`);
        }
        // One stream opener: EventSource is allowed ONLY inside class FeedClient in feed.ts (ADR 0067, Contract 3).
        if (inWeb && node.name === "EventSource" && !insideType(node)) {
          const parent = node.parent;
          if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed)
            return;
          if (
            parent?.type === "Property" &&
            parent.key === node &&
            !parent.computed &&
            !parent.shorthand
          )
            return;
          const isNew = parent?.type === "NewExpression" && parent.callee === node;
          const opener = file === "apps/web/src/work/feed.ts" && insideClass(node, "FeedClient");
          if (!(isNew && opener)) {
            report(
              node,
              "EventSource may only be instantiated inside class FeedClient in apps/web/src/work/feed.ts.",
            );
          }
        }
      },
      MemberExpression(node) {
        if (
          inWeb &&
          !node.computed &&
          node.property.type === "Identifier" &&
          node.property.name === "getReader"
        ) {
          report(
            node,
            "Streaming fetch bodies via .getReader() are forbidden in web production code (6-socket budget).",
          );
        }
      },
      Literal(node) {
        if (inWeb && node.value === "text/event-stream") {
          report(
            node,
            'Raw "text/event-stream" is forbidden in web production code; use FeedClient (/feed).',
          );
        }
      },
      JSXOpeningElement(node) {
        if (
          checkDuctsComposition &&
          node.name.type === "JSXIdentifier" &&
          DUCTS_FORBIDDEN_TAGS.has(node.name.name)
        ) {
          report(
            node,
            `Ducts/fans content cannot render structural component <${node.name.name}>.`,
          );
        }
      },
      VariableDeclarator(node) {
        if (!checkSelection || !node.init || node.init.type !== "CallExpression") return;
        const callee = node.init.callee;
        const hookName =
          callee.type === "Identifier"
            ? callee.name
            : callee.type === "MemberExpression" &&
                callee.object.type === "Identifier" &&
                callee.object.name === "React" &&
                callee.property.type === "Identifier"
              ? callee.property.name
              : null;
        if (hookName !== "useState" && hookName !== "useRef") return;
        const varName =
          node.id.type === "ArrayPattern"
            ? node.id.elements[0]?.type === "Identifier"
              ? node.id.elements[0].name
              : null
            : node.id.type === "Identifier"
              ? node.id.name
              : null;
        if (
          !varName ||
          !/^(?:selected(?:Ids?|Keys?|Rows?|Elements?|Threads?|Fans?)?|selection|picked(?:Ids?|Keys?)?|active(?:Id|Key))$/i.test(
            varName,
          )
        )
          return;
        const arg0 = node.init.arguments[0];
        if (arg0?.type === "Literal" && typeof arg0.value === "boolean") return;
        const typeParam = node.init.typeArguments?.params?.[0];
        if (typeParam) {
          const text = context.sourceCode.getText(typeParam).trim();
          if (/^(?:boolean|HTML\w*Element)(?:\s*\|\s*null)?$/.test(text)) return;
        }
        report(
          node,
          `Production selection "${varName}" must belong to Page, not React ${hookName}.`,
        );
      },
    };
  },
};

const domainInvariantsRule = {
  meta: {
    type: "problem",
    schema: ROOT_SCHEMA,
    docs: {
      description:
        "Enforce targeted AST invariants (snapshot slots, call entries, fixture lanes, receipts).",
    },
    messages: {
      violation: "{{message}}",
    },
  },
  create(context) {
    const file = normalizePath(context.filename, context.options[0]?.root);
    const report = (node, message) =>
      context.report({ node, messageId: "violation", data: { message } });

    const checkSnapshotSlots =
      file.startsWith("products/") && !file.endsWith(".test.ts") && !SNAPSHOT_SLOT_EXEMPT.has(file);
    const checkCallEntries = K1_CALL_ENTRY_FILES.has(file);
    const checkFixtureLane =
      file === "apps/host/src/demo-owner.ts" ||
      file === "packages/host-contracts/src/fixture-host.ts" ||
      ((file.startsWith("apps/web/src/") || /^products\/[^/]+\/web\/src\//.test(file)) &&
        !isTestOrFixture(file.replace(/fixture[^/]*\.[jt]sx?$/, "x.ts")) &&
        /fixture[^/]*\.[jt]sx?$/.test(file));
    const checkActionReceipts = file === "packages/host-contracts/src/agent/action-receipts.ts";

    if (!checkSnapshotSlots && !checkCallEntries && !checkFixtureLane && !checkActionReceipts)
      return {};

    const dottedCatalogKey = (node) => {
      const val = literalString(node);
      return val !== undefined && /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/.test(val);
    };
    const dottedOpKey = (node) => {
      const val = literalString(node);
      return val !== undefined && /^[\w-]+\.[\w.-]+$/.test(val);
    };
    const isEqualityOp = (op) => op === "===" || op === "==" || op === "!==" || op === "!=";

    return {
      Identifier(node) {
        if (
          checkSnapshotSlots &&
          (node.name === "ductParameterSlots" || node.name === "ductSlotRequest")
        ) {
          report(
            node,
            `Product snapshot slots cannot bypass terminal-flow selection ("${node.name}").`,
          );
        }
      },
      BinaryExpression(node) {
        if (!isEqualityOp(node.operator)) return;
        if (checkCallEntries) {
          const leftText = context.sourceCode.getText(node.left);
          const rightText = context.sourceCode.getText(node.right);
          const badKey = /^(?:(?:body\.)?work\.route|work\.key\.binding|kind)$/;
          if (
            dottedCatalogKey(node.left) ||
            dottedCatalogKey(node.right) ||
            badKey.test(leftText) ||
            badKey.test(rightText)
          ) {
            report(
              node,
              "Call entry must read declarations, never branch on catalog, route, or command kind keys.",
            );
          }
        }
        if (checkFixtureLane) {
          const text = context.sourceCode.getText(node);
          const dispatchKey = (part) =>
            /(?:^|\.)(?:key|opKey|operationKey|op)$/.test(context.sourceCode.getText(part));
          if (
            dottedOpKey(node.left) ||
            dottedOpKey(node.right) ||
            (dispatchKey(node.left) && literalString(node.right) !== undefined) ||
            (dispatchKey(node.right) && literalString(node.left) !== undefined) ||
            /\bseed\.route\b/.test(text)
          ) {
            report(node, "Fixture transport cannot branch on operation keys or seed routes.");
          }
        }
      },
      SwitchCase(node) {
        if (!node.test) return;
        if (checkCallEntries && dottedCatalogKey(node.test)) {
          report(node, "Call entry switch cannot branch on dotted catalog keys.");
        }
        if (checkFixtureLane) {
          const disc = node.parent?.discriminant;
          const dispatchDisc =
            disc && /(?:^|\.)(?:key|opKey|operationKey|op)$/.test(context.sourceCode.getText(disc));
          if (dottedOpKey(node.test) || dispatchDisc) {
            report(node, "Fixture transport switch cannot branch on operation keys.");
          }
        }
      },
      Literal(node) {
        if (
          checkActionReceipts &&
          typeof node.value === "string" &&
          /^[a-z][\w-]*(?:\.[\w-]+)+$/.test(node.value)
        ) {
          report(
            node,
            `Generic receipt projections cannot name route or operation key "${node.value}".`,
          );
        }
      },
    };
  },
};

const HOST_CORE_SRC = "packages/host-core/src/";
/** Process globals the core replaces with ports; naming one means a global leaked back in. */
const HOST_CORE_GLOBALS = new Set(["hostPeDb", "sharedPeDb", "hostState", "hostOwnership"]);

/**
 * ADR 0072 Gates 1/4 at the line: `@pe/host-core` source imports nothing Node-bound and reaches
 * SQLite only through the `CoreDb` port. Gate 2 (neutral bundle) catches the same imports
 * transitively; this names the offending line as it is typed.
 */
const hostCoreRule = {
  meta: {
    type: "problem",
    schema: ROOT_SCHEMA,
    docs: { description: "Keep @pe/host-core portable: no Node imports, no raw SQLite calls." },
    messages: { violation: "{{message}}" },
  },
  create(context) {
    const file = normalizePath(context.filename, context.options[0]?.root);
    if (!file.startsWith(HOST_CORE_SRC)) return {};
    const report = (node, message) =>
      context.report({ node, messageId: "violation", data: { message } });
    // `Stream.run(...)` and friends are Effect's, not a driver's.
    const effectBindings = new Set();
    const specVisitors = visitModuleSpecifiers(({ node, spec, kind }) => {
      if (kind === "import" && (spec === "effect" || spec.startsWith("effect/")))
        for (const s of node.specifiers ?? []) if (s.local?.name) effectBindings.add(s.local.name);
      const target = spec.startsWith(".") ? posix.join(posix.dirname(file), spec) : spec;
      if (
        spec.startsWith("node:") ||
        isBuiltin(spec) ||
        /^@effect\/platform-node(?:-shared)?(?:\/|$)/.test(spec) ||
        /^@pe\/(?:host-contracts|product-catalog)\/node(?:\/|$)/.test(spec) ||
        /^@pe\/(?:browser|mcps|host|web)(?:\/|$)/.test(spec) ||
        target === "apps" ||
        target.startsWith("apps/")
      )
        report(node, `@pe/host-core cannot import "${spec}": the core runs without Node or apps.`);
    });
    const memberName = (callee) =>
      callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.type === "Identifier"
        ? callee.property.name
        : null;
    return {
      ...specVisitors,
      CallExpression(node) {
        specVisitors.CallExpression(node);
        const name = memberName(node.callee);
        if (name === "prepare")
          report(node, "@pe/host-core reaches SQLite only through CoreDb; no raw .prepare().");
        if (
          name === "run" &&
          !(node.callee.object.type === "Identifier" && effectBindings.has(node.callee.object.name))
        )
          report(
            node,
            "@pe/host-core cannot call .run(): drivers disagree on its result; use .returning() or .all().",
          );
      },
      Identifier(node) {
        if (HOST_CORE_GLOBALS.has(node.name))
          report(node, `@pe/host-core cannot name process global "${node.name}"; take a port.`);
      },
    };
  },
};

export default {
  meta: { name: "pe-boundaries" },
  rules: {
    "import-boundaries": importBoundariesRule,
    "product-layers": productLayersRule,
    "route-boundaries": routeBoundariesRule,
    "domain-invariants": domainInvariantsRule,
    "host-core": hostCoreRule,
  },
};
