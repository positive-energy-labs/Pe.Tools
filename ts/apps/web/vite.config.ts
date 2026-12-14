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
  // Server-only secrets (LLAMA_CLOUD_API_KEY, ANTHROPIC_API_KEY) live in the
  // workspace-root .env, one level above apps/web. Vite only surfaces
  // VITE_-prefixed vars to import.meta.env, so lift the ones our API route
  // handlers read into process.env for the dev/SSR server process.
  const rootEnv = loadEnv(mode, `${import.meta.dirname}/../..`, "");
  const serverKeys = ["LLAMA_CLOUD_API_KEY", "ANTHROPIC_API_KEY", "PE_PDF_AUDIT_MODEL"];
  for (const key of serverKeys) {
    if (rootEnv[key] && !process.env[key]) process.env[key] = rootEnv[key];
  }

  // Dev-only reading source for /ducts: a saved `ducts.snapshot` (`src/ducts/route.tsx`).
  const ductsFixture = mode === "development" ? process.env.PE_DUCTS_FIXTURE : undefined;

  // The app names the one host it belongs to, frozen into its module graph. A build is for the
  // installed host unless it is made for this checkout's own host: `PE_WEB_CHECKOUT_HOST=1` (what
  // `apps/host/scripts/run-t3-pe.ts` serves), or a read-only view of another checkout's host.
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
      // Published Page links name the backend in dev. Only this exact owner may be rebased
      // into the frontend's existing Page viewer; another loopback host is another namespace.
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
      // proto: with a saved ducts fixture and no host, answer the shell's one
      // required host call so /ducts opens in a plain browser. Throwaway.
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
        // Says beside the built app which host it names, so whoever serves it can check first.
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
        // Installed lane serves dist/client statically from the host (no node SSR
        // process), so the build must emit an index.html shell. A server-function
        // route would be dev-lane only by consequence; none exists.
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
      // Chromium only (browser policy, 2026-12-09): Tailwind's optimizer targets Chrome 111 and lowers
      // light-dark() into a prefers-color-scheme query, which ignores ground's inline color-scheme (a
      // saved theme). Vite minifies the CSS for Chromium 123+ instead, where light-dark() is native.
      tailwindcss({ optimize: false }) as never,
      chromiumCss(),
      devtools({
        // Only the browser's Router panel is used. The server bus owns a second TCP
        // listener that outlives vite.close() and prevents checkout shutdown.
        eventBusConfig: { enabled: false },
        injectSource: { enabled: false },
        consolePiping: { enabled: false },
      }) as never,
    ],
    server: {
      host: "127.0.0.1",
      // Per checkout, so worktrees run dev side by side. A collision walks to the next free port; the
      // host records the origin that actually bound (dev.ts), so nothing else names this number.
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
      // Private symbolication only: "hidden" emits maps without a sourceMappingURL, the chunk and
      // its map share a debug id, sources are repo-relative, and no source text is embedded.
      // stage-web.ts moves every map out of the served client tree.
      sourcemap: "hidden",
      rolldownOptions: {
        output: {
          // Feedback notes name the picked component; minified names would read `p`.
          keepNames: true,
          ...privateSourceMaps,
        },
      },
    },
    worker: { rolldownOptions: { output: privateSourceMaps } },
    optimizeDeps: {
      // ponytail: the dev host's optimizer held its bundle until static-import crawl end and the
      // crawl never ended on 2026-09-11 (504 Outdated Optimize Dep forever, `deps_temp_*` never
      // committed). Serve the bundle as soon as it exists; a hanging import then shows up as one
      // pending request instead of a blank page.
      include: ["react", "react-dom", "react/jsx-runtime"],
    },
    lint: {
      options: {
        typeAware: true,
      },
    },
    fmt: {},
    // Vitest's 5 s default fails honest tests when this box runs several suites at once (a 1.2 s grid
    // test took 5 s). 15 s still fails a hang within the minute.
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
/** Map sources name repo files only; anything outside the checkout keeps just its file name. */
function repoRelativeSource(source: string, mapPath: string) {
  const relative = path.relative(repoRoot, resolve(dirname(mapPath), source));
  return relative.startsWith("..") || path.isAbsolute(relative)
    ? `external/${path.basename(source)}`
    : relative.split(path.sep).join("/");
}

// SHIM: TanStack Start's dev-server plugin silently skips registering its SSR document middleware
// under Vite 8 / Vite+ (its `isRunnableDevEnvironment` guard rejects the Vite+ ssr environment), so
// document routes fall through and `GET /` 404s while `GET /@vite/client` still returns 200.
// Forcing `tanstackStart({ vite: { installDevServerMiddleware: true } })` hits the same guard, so
// instead this dev-only plugin feature-checks `server.environments.ssr.runner.import`, imports
// `virtual:tanstack-start-server-entry`, and forwards document requests to its `fetch` handler.
// `runner.import` must stay bound to `runner` (it needs itself as `this`, else "Cannot read
// properties of undefined (reading 'cachedModule')"). Upstream: TanStack/router#7614.
// Related: do NOT set `ssr.noExternal: true` here — it forces React's CJS entry through the Vite+
// SSR evaluator and SSR dies with "module is not defined" at react/index.js; `resolve.dedupe` above
// is the correct monorepo guard.
// Removal condition: upstream TanStack Start registers its dev SSR middleware under Vite+ (or this
// app stops running Start through Vite+). Then delete this plugin and verify `GET /`, `GET /about`,
// `GET /@vite/client` all return 200 under `vp dev`, plus `vp check` and `vp build`.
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
  // The SSR fetch can resolve after the response was already answered elsewhere (client abort,
  // another middleware) — writing then throws "Cannot set headers after they are sent".
  if (res.headersSent) return;
  res.statusCode = response.status;
  res.statusMessage = response.statusText;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}
