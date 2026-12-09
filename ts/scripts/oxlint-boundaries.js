/**
 * Mechanical import, layer, route, and AST boundary rules enforced natively by oxlint.
 * Replaces redundant Vitest regex/AST guard suites with instant per-edit lint checks.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
      if (!entry.isDirectory() || entry.name === "design-system") continue;
      if (existsSync(join(webSrc, entry.name, "route.ts"))) routes.add(entry.name);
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
      if (existsSync(join(webDir, "route.ts"))) routes.add(`products/${product.name}/web`);
      const subRoutes = join(webDir, "routes");
      if (existsSync(subRoutes)) {
        for (const sub of readdirSync(subRoutes, { withFileTypes: true })) {
          if (sub.isDirectory() && existsSync(join(subRoutes, sub.name, "route.ts"))) {
            routes.add(`products/${product.name}/web`);
          }
        }
      }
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
  "packages/host-contracts/src/product-paths.ts",
  "packages/host-contracts/src/service-identity.ts",
  "apps/host/src/acquisition.ts",
  "apps/host/src/machine.ts",
  "apps/host/src/product-paths.ts",
]);

const LOWER_PACKAGES = new Set(["host-contracts", "agent-contracts", "runtime", "kit"]);

const HOST_DOOR_INFRASTRUCTURE = new Set([
  "apps/web/src/host/resource-stream.ts",
  "apps/web/src/host/catalog-client.ts",
  "apps/web/src/route/host.ts",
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
  "packages/web-kernel/src/revit/observation.tsx",
]);

const CHROME_NAMES = new Set([
  "Pane",
  "PaneSplit",
  "GraphLayoutView",
  "GraphLayoutState",
  "GraphPaneState",
  "PaneApi",
]);
const PANE_MODULE = /(^|\/)(lang\/)?pane(\.tsx?)?$/;
const LAYOUT_MODULE = /(^|\/)graph-layout(\.tsx?)?$/;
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
    const inWebOrKitSrc = file.startsWith("apps/web/src/") || file.startsWith("packages/kit/src/");

    const visitors = visitModuleSpecifiers(({ node, spec, kind, typeOnly }) => {
      // 1. No @radix-ui/* anywhere in ts/
      if (spec.startsWith("@radix-ui/")) {
        report(node, "Import the @base-ui primitive instead of @radix-ui/*.");
      }

      // 2. No @tanstack/react-query anywhere in ts/
      if (spec === "@tanstack/react-query" || spec.startsWith("@tanstack/react-query/")) {
        report(node, "@tanstack/react-query is retired; do not import it.");
      }

      // 3. One hotkey door: only packages/kit/src/keys.tsx may import @tanstack/react-hotkeys
      if (
        inWebOrKitSrc &&
        file !== "packages/kit/src/keys.tsx" &&
        (spec === "@tanstack/react-hotkeys" || spec.startsWith("@tanstack/react-hotkeys/"))
      ) {
        report(
          node,
          "Bind hotkeys through useScopeKeys from @pe/kit/keys instead of @tanstack/react-hotkeys.",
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

      // 6. Shared packages (excluding mcps) cannot import products or @pe/mcps
      if (inSharedPkg) {
        const normalized = spec.startsWith(".") ? posix.join(posix.dirname(file), spec) : spec;
        const pkgRoot = spec
          .split("/")
          .slice(0, spec.startsWith("@") ? 2 : 1)
          .join("/");
        if (
          PRODUCT_NAMES.has(pkgRoot) ||
          normalized === "products" ||
          normalized.startsWith("products/") ||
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

      // 8. Lower packages direction (host-contracts, agent-contracts, runtime, kit)
      if (inLowerPkgSrc) {
        const forbidden =
          /^@pe\/(?:mcps|host|web)(?:\/|$)/.test(spec) ||
          /(?:^|\/)apps\/(?:host|web)(?:\/|$)/.test(spec) ||
          /(?:^|\/)mcps(?:\/|$)/.test(spec) ||
          (pkgName === "kit" && /^#\/(?:host|route|scene)(?:\/|$)/.test(spec)) ||
          (pkgName !== "runtime" &&
            pkgName !== "kit" &&
            (/^@pe\/runtime(?:\/|$)/.test(spec) || /(?:^|\/)runtime(?:\/|$)/.test(spec)));
        if (forbidden) {
          report(node, `Lower package "${pkgName}" cannot depend on "${spec}".`);
        }
      }

      // 9. agent-contracts leaf & ducts-domain boundary
      if (file === "packages/agent-contracts/src/families-progress.ts" && spec.startsWith(".")) {
        report(node, "families-progress.ts must remain a leaf with no relative imports.");
      }
      if (file.startsWith("packages/agent-contracts/src/") && spec.startsWith("@pe/ducts-domain")) {
        report(node, "@pe/agent-contracts cannot import @pe/ducts-domain.");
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
      (inWeb || inWebKernel) &&
      !isDesignSystem &&
      !file.startsWith("apps/web/src/shell/") &&
      !HOST_DOOR_INFRASTRUCTURE.has(file);
    const checkSelection =
      inWeb &&
      !isDesignSystem &&
      file.endsWith(".tsx") &&
      !/^apps\/web\/src\/(?:shell|host|navigation|scene|kit|workbench|routes)\//.test(file);
    const checkRawTransport = inWeb && file !== "apps/web/src/host/catalog-client.ts";
    const checkDuctsComposition = DUCTS_COMPOSITION_FILES.has(file);

    const specVisitors = visitModuleSpecifiers(({ node, spec, kind }) => {
      // 1. Route chrome imports (ADR 0035 rule 5)
      if (inRouteFolder && kind === "import") {
        const layout = LAYOUT_MODULE.test(spec);
        const pane = PANE_MODULE.test(spec);
        const kit = spec === "@pe/kit";
        if (layout || pane || kit) {
          const taken = (node.specifiers ?? [])
            .map((s) => (s.type === "ImportSpecifier" ? getImportedName(s) : s.local?.name))
            .filter((name) => name && (layout || CHROME_NAMES.has(name)));
          if (taken.length) {
            report(
              node,
              `Route module cannot import chrome (${taken.join(", ")}) from "${spec}"; return a Body and let the kernel compose panes.`,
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
        } else if (clean === "packages/mcps/src/shared/action-client") {
          const named =
            kind === "import" && node.specifiers?.every((s) => s.type === "ImportSpecifier");
          const bad =
            !named ||
            node.specifiers.some((s) => !INERT_ACTION_CLIENT_EXPORTS.has(getImportedName(s) ?? ""));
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
        // One AtomRegistry.make( in apps/web/src/shell/owner.ts
        if (
          inWeb &&
          file !== "apps/web/src/shell/owner.ts" &&
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.object.type === "Identifier" &&
          node.callee.object.name === "AtomRegistry" &&
          node.callee.property.type === "Identifier" &&
          node.callee.property.name === "make"
        ) {
          report(node, "AtomRegistry.make() belongs only in apps/web/src/shell/owner.ts.");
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
        // One stream opener: EventSource as a value outside PeReadings in resource-stream.ts.
        // Exception while both stream clients exist: FeedClient opens the tab's one `/feed` stream
        // (ADR 0067, Contract 3). Step B deletes resource-stream.ts and leaves FeedClient the only one.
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
          const opener =
            (file === "apps/web/src/host/resource-stream.ts" && insideClass(node, "PeReadings")) ||
            (file === "apps/web/src/work/feed-client.ts" && insideClass(node, "FeedClient"));
          if (!(isNew && opener)) {
            report(
              node,
              "EventSource may only be instantiated inside class PeReadings in apps/web/src/host/resource-stream.ts or class FeedClient in apps/web/src/work/feed-client.ts.",
            );
          }
        }
      },
      NewExpression(node) {
        if (
          inWeb &&
          file !== "apps/web/src/host/resource-stream.ts" &&
          node.callee.type === "Identifier" &&
          node.callee.name === "PeReadings"
        ) {
          report(
            node,
            "PeReadings may only be instantiated in apps/web/src/host/resource-stream.ts.",
          );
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
            'Raw "text/event-stream" is forbidden in web production code; use peReadings.',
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
    const checkActionReceipts = file === "packages/agent-contracts/src/action-receipts.ts";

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

export default {
  meta: { name: "pe-boundaries" },
  rules: {
    "import-boundaries": importBoundariesRule,
    "product-layers": productLayersRule,
    "route-boundaries": routeBoundariesRule,
    "domain-invariants": domainInvariantsRule,
  },
};
