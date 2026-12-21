import { localMaxWorkers } from "./tests/local-workers.ts";

const rawSocketImports = [
  { name: "ws", message: "Use @pe/runtime/node-websocket for the error listener." },
  { name: "@effect/platform-node", importNames: ["NodeSocket"] },
  "@effect/platform-node/NodeSocket",
  "@effect/platform-node-shared/NodeSocket",
];
const config = {
  fmt: {
    ignorePatterns: [
      "**/dist/**",
      "**/dist-installed/**",
      "**/node_modules/**",
      "**/.artifacts/**",
      "**/fixtures/**/*.json",
      "**/native-recordings/**/*.json",
      "**/routeTree.gen.ts",
      "packages/host-contracts/generated/**",
      "packages/host-contracts/src/agent/generated/command-axes.generated.ts",
      "apps/host/src/product-executors.generated.ts",
      "packages/product-catalog/src/core-skills.generated.ts",
      "packages/product-catalog/src/guides.generated.ts",
      "packages/product-catalog/src/product-actions.generated.ts",
      "packages/product-catalog/src/product-catalog.generated.ts",
      "packages/product-catalog/src/product-contracts.generated.ts",
      "packages/product-catalog/src/product-operations.generated.ts",
      "**/pe-revit-wire.ts",
      "**/product.g.ts",
    ],
  },
  lint: {
    ignorePatterns: [
      "**/dist/**",
      "**/dist-installed/**",
      "**/node_modules/**",
      "**/.artifacts/**",
      "packages/host-contracts/generated/**",
    ],
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "pe", specifier: "./scripts/oxlint-effect-edge.js" },
      { name: "pe-comments", specifier: "./scripts/oxlint-comments.js" },
      { name: "pe-boundaries", specifier: "./scripts/oxlint-boundaries.js" },
      { name: "browser-address", specifier: "./scripts/oxlint-browser-window.js" },
    ],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "pe-comments/allowlist": "error",
      "browser-address/no-traversal": "error",
      "pe-boundaries/import-boundaries": "error",
      "pe-boundaries/product-layers": "error",
      "pe-boundaries/route-boundaries": "error",
      "pe-boundaries/domain-invariants": "error",
      "pe-boundaries/host-core": "error",
    },
    overrides: [
      { files: ["apps/**", "packages/**"], rules: { "pe/effect-edge": "error" } },
      {
        files: ["apps/web/src/**", "packages/web-kernel/src/**", "products/*/web/src/**"],
        rules: {
          "no-restricted-globals": [
            "error",
            "parent",
            "top",
            "frames",
            "self",
            "opener",
            "location",
            "history",
            "navigation",
            "globalThis",
            "open",
          ],
          "browser-address/window-member": "error",
        },
      },
      {
        files: ["packages/web-kernel/src/shell/browser-address.ts"],
        rules: {
          "no-restricted-globals": ["error", "history", "navigation"],
          "browser-address/window-member": "off",
        },
      },
      {
        files: [
          "packages/web-kernel/src/test-setup.ts",
          "**/*.{test,test-support,test.fixture}.{ts,tsx}",
        ],
        rules: {
          "no-restricted-globals": "off",
          "browser-address/window-member": "off",
          "browser-address/no-traversal": "off",
        },
      },
      {
        files: ["apps/host/src/**", "packages/browser/src/**"],
        rules: {
          "no-restricted-globals": ["error", "WebSocket"],
          "no-restricted-imports": [
            "error",
            {
              paths: rawSocketImports,
            },
          ],
        },
      },
      {
        files: ["apps/host/src/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: [
                ...rawSocketImports,
                { name: "child_process", message: "Use @pe/host-internal/host-child." },
                { name: "node:child_process", message: "Use @pe/host-internal/host-child." },
              ],
            },
          ],
        },
      },
    ],
    options: { typeAware: process.env.PE_GATE_FAST !== "1" },
  },
  test: {
    exclude: [
      "**/node_modules/**",
      "**/dist-installed/**",
      "**/.artifacts/**",
      "**/families/workflow.test.tsx",
    ],
    globalSetup: ["./tests/isolated-home/global-setup.ts"],
    setupFiles: ["./tests/isolated-home/setup.ts"],
    ...localMaxWorkers(),
  },
  run: {
    cache: true,
  },
} satisfies import("vite-plus").UserConfig;

const vitePlus = await import("vite-plus").catch(() => undefined);
export default vitePlus ? vitePlus.defineConfig(config) : config;
