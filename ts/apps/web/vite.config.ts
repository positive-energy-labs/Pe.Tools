import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import path, { dirname, resolve } from "node:path";
import { checkoutRoot } from "./checkout-paths.ts";
import { devIcons } from "./dev-icons.ts";
import {
  checkoutIngress,
  checkoutServiceName,
  devHostProxy,
  readHostCheckout,
} from "./dev-proxy.ts";
import { receiptBuildDefines } from "../host/src/build-stamp.ts";
import { localMaxWorkers } from "../../tests/local-workers.ts";
import { chromiumCss } from "../../tools/chromium-css.ts";
import { devFrontendPort } from "@pe/host-contracts/node/service-identity";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { devtools } from "@tanstack/devtools-vite";
import type { Plugin } from "vite-plus";
import { defineConfig, loadEnv, searchForWorkspaceRoot } from "vite-plus";

import { tanstackStart } from "@tanstack/react-start/plugin/vite";

const privateSourceMaps = {
  sourcemapDebugIds: true,
  sourcemapExcludeSources: true,
  sourcemapPathTransform: repoRelativeSource,
};

const config = defineConfig(({ mode, command }) => {
  const rootEnv = loadEnv(mode, `${import.meta.dirname}/../..`, "");
  const serverKeys = ["LLAMA_CLOUD_API_KEY", "ANTHROPIC_API_KEY", "PE_PDF_AUDIT_MODEL"];
  for (const key of serverKeys) {
    if (rootEnv[key] && !process.env[key]) process.env[key] = rootEnv[key];
  }

  const ductsFixture = mode === "development" ? process.env.PE_DUCTS_FIXTURE : undefined;

  const runtimeService =
    command === "build" && !readHostCheckout() && process.env.PE_WEB_CHECKOUT_HOST !== "1"
      ? hostProcessIdentity.serviceName
      : checkoutServiceName();

  return {
    define: {
      "import.meta.env.VITE_DUCTS_FIXTURE": JSON.stringify(
        ductsFixture ? `/@fs/${ductsFixture.replaceAll("\\", "/")}` : "",
      ),
      __PE_WEB_RECEIPT_BUILD__: receiptBuildDefines(command === "build" ? "release" : "dev")
        .__PE_WEB_RECEIPT_BUILD__,
      "import.meta.env.PE_RUNTIME_SERVICE": JSON.stringify(runtimeService),
      "import.meta.env.PE_RUNTIME_ORIGIN": JSON.stringify(
        command === "serve" || readHostCheckout() ? (process.env.PE_TOOLS_HOST_BASE_URL ?? "") : "",
      ),
    },
    plugins: [
      {
        name: "pe:browser-node-boundary",
        apply: "build",
        enforce: "pre",
        resolveId(id, importer) {
          if (this.environment.config.consumer === "client" && isBuiltin(id))
            this.error(`Browser import reaches Node builtin ${id} from ${importer}`);
        },
      },
      devIcons(),
      !!ductsFixture && {
        name: "proto-fixture-environment",
        configureServer(server: {
          middlewares: {
            use: (
              fn: (
                req: { url?: string },
                res: { setHeader: (k: string, v: string) => void; end: (b: string) => void },
                next: () => void,
              ) => void,
            ) => void;
          };
        }) {
          server.middlewares.use((req, res, next) => {
            if (!req.url?.startsWith("/pe/environment")) return next();
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                environmentId: "00000000-0000-4000-8000-000000000001",
                paired: true,
                local: true,
              }),
            );
          });
        },
      },
      checkoutIngress(),
      {
        name: "pe:web-build-owner",
        apply: "build",
        generateBundle() {
          if (this.environment.name !== "client") return;
          this.emitFile({
            type: "asset",
            fileName: "pe-web-build.json",
            source: `${JSON.stringify({ service: runtimeService })}\n`,
          });
        },
      },
      tanstackStart({
        router: {
          quoteStyle: "double",
          semicolons: true,
        },
        spa: {
          enabled: true,
          prerender: {
            outputPath: "/index.html",
            crawlLinks: false,
          },
        },
      }) as never,
      tanstackStartVite8DevMiddleware() as never,
      react() as never,
      // FOOTGUN: Tailwind's Chrome 111 target lowers light-dark() to a media query and ignores the saved theme.
      tailwindcss({ optimize: false }) as never,
      chromiumCss(),
      devtools({
        // FOOTGUN: The router devtools server bus keeps a second TCP listener after vite.close(), preventing shutdown.
        eventBusConfig: { enabled: false },
        injectSource: { enabled: false },
        consolePiping: { enabled: false },
      }) as never,
    ],
    server: {
      host: "127.0.0.1",
      port: devFrontendPort(checkoutRoot),
      strictPort: false,
      allowedHosts: ["127.0.0.1"],
      cors: false,
      fs: {
        allow: [
          searchForWorkspaceRoot(import.meta.dirname),

          resolve(checkoutRoot, "examples/pods"),
          ...(ductsFixture ? [dirname(ductsFixture)] : []),
        ],
      },
      proxy: process.env.PE_TOOLS_HOST_BASE_URL
        ? devHostProxy(process.env.PE_TOOLS_HOST_BASE_URL)
        : undefined,
    },
    resolve: {
      tsconfigPaths: true,
      dedupe: ["react", "react-dom"],
    },
    build: {
      cssTarget: "chrome123",
      sourcemap: "hidden",
      rolldownOptions: {
        output: {
          keepNames: true,
          ...privateSourceMaps,
        },
      },
    },
    worker: { rolldownOptions: { output: privateSourceMaps } },
    optimizeDeps: {
      // FOOTGUN: Vite can stall the static import crawl indefinitely, leaving optimized dependencies unpublished and requests stuck on HTTP 504.
      include: ["react", "react-dom", "react/jsx-runtime"],
    },
    lint: {
      options: {
        typeAware: true,
      },
    },
    fmt: {},
    test: {
      setupFiles: [
        "../../tests/isolated-home/setup.ts",
        fileURLToPath(import.meta.resolve("@pe/web-kernel/test-setup")),
      ],
      testTimeout: 15_000,
      ...localMaxWorkers(),
      globalSetup: ["../../tests/isolated-home/global-setup.ts"],
    },
  };
});

export default config;

const repoRoot = resolve(import.meta.dirname, "../../..");
function repoRelativeSource(source: string, mapPath: string) {
  const relative = path.relative(repoRoot, resolve(dirname(mapPath), source));
  return relative.startsWith("..") || path.isAbsolute(relative)
    ? `external/${path.basename(source)}`
    : relative.split(path.sep).join("/");
}

// SHIM: 2026-12-21 Remove the dev middleware when TanStack Start registers SSR under Vite+. Without it document requests return 404.
function tanstackStartVite8DevMiddleware(): Plugin {
  return {
    name: "pe:tanstack-start-vite8-dev-middleware",
    apply: "serve",
    configureServer(server) {
      return () => {
        const ssr = server.environments?.ssr as
          | { runner?: { import?: (id: string) => Promise<unknown> } }
          | undefined;
        const runner = ssr?.runner;

        if (typeof runner?.import !== "function") {
          return;
        }

        const importServerEntry = runner.import.bind(runner);

        server.middlewares.use(async (req, res, next) => {
          try {
            const mod = (await importServerEntry("virtual:tanstack-start-server-entry")) as {
              default?: { fetch?: (request: Request) => Promise<Response> };
            };
            const response = await mod.default?.fetch?.(toRequest(req));

            if (!response) {
              next();
              return;
            }

            await sendResponse(res, response);
          } catch (error) {
            next(error);
          }
        });
      };
    },
  };
}

function toRequest(req: {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
}) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }

  const url = new URL(req.url ?? "/", `http://${headers.get("host") ?? "localhost"}`);
  const method = req.method ?? "GET";
  const init = {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : req,
    duplex: "half",
  } as RequestInit & { duplex?: "half" };

  return new Request(url, init);
}

async function sendResponse(
  res: {
    statusCode: number;
    statusMessage: string;
    headersSent: boolean;
    setHeader(name: string, value: string): void;
    end(data?: Buffer): void;
  },
  response: Response,
) {
  if (res.headersSent) return;
  res.statusCode = response.status;
  res.statusMessage = response.statusText;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}
