import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";
import {
  Headers,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
  HttpStaticServer,
} from "effect/http";
import { appRouteByPath } from "@pe/host-contracts/agent";
import { InvalidRead } from "./http-problems.ts";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { requireHostMount } from "./command-registry.ts";
import { normalizePePath } from "./pe-path.ts";

/**
 * Where the built SPA lives (Pillar 5):
 * - installed lane: `<exeDir>/web/client` (the contract with the C# packaging side).
 * - dev: `PE_TOOLS_WEB_DIST` if set (dev usually runs vite with HMR instead, so this is normally
 *   unset and static serving is skipped).
 */
export function resolveWebRoot(
  config: Pick<DesktopHostConfigValue, "lane" | "executablePath"> = resolveDesktopHostConfig(),
): string | null {
  const bundled = join(dirname(config.executablePath), "web", "client");
  return process.env.PE_TOOLS_WEB_DIST?.trim() || (config.lane === "installed" ? bundled : null);
}

/**
 * SPA static layer, mounted at `GET /*` and merged LAST so API routes win. Its deps
 * (FileSystem/Path/HttpPlatform/Etag) are already bundled by `NodeHttpServer.layer`. When the root
 * is absent, live serving is a no-op; the historical refusal boundary reports missing web assets.
 */
export function staticSpaLayer(
  root: string | null,
  refused?: Effect.Effect<HttpServerResponse.HttpServerResponse, InvalidRead>,
) {
  const webRoot = root && existsSync(root) ? root : null;
  if (!webRoot && !refused) return Layer.empty;
  return Layer.unwrap(
    Effect.gen(function* () {
      const serve = webRoot
        ? (yield* HttpStaticServer.make({ root: webRoot, spa: true, index: "index.html" })).pipe(
            Effect.catch(HttpServerRespondable.toResponse),
          )
        : Effect.fail(
            new InvalidRead({
              message: "Recording web assets are unavailable",
              status: 503,
              problem: "recording.coverage",
            }),
          );
      const serveWeb = (request: HttpServerRequest.HttpServerRequest) =>
        Effect.gen(function* () {
          const response = yield* serve;
          const asset = request.url.startsWith("/assets/");
          // The static server omits Content-Type on 304. Resolve the same representation
          // without preconditions to distinguish an asset from an HTML file or SPA fallback.
          const representation =
            asset && response.status === 304
              ? yield* Effect.provideService(
                  serve,
                  HttpServerRequest.HttpServerRequest,
                  request.modify({
                    headers: Headers.removeMany(request.headers, [
                      "if-match",
                      "if-unmodified-since",
                      "if-none-match",
                      "if-modified-since",
                      "range",
                    ]),
                  }),
                )
              : response;
          const immutable =
            asset &&
            (representation.status === 200 || representation.status === 206) &&
            !representation.headers["content-type"]?.startsWith("text/html");
          const cached = HttpServerResponse.setHeader(
            response,
            "cache-control",
            immutable ? "public, max-age=31536000, immutable" : "no-cache",
          );
          // The policy follows the path Pe admits and routes (`/activity/`, `/%61ctivity` too).
          const path = normalizePePath(request.url);
          const policy = path ? appRouteByPath(path)?.referrerPolicy : undefined;
          return policy ? HttpServerResponse.setHeader(cached, "referrer-policy", policy) : cached;
        });
      if (!refused) return HttpRouter.add("GET", "/*", serveWeb);
      // One fallback dispatcher: API/control requests never compete with the SPA wildcard.
      return HttpRouter.add(
        ...requireHostMount("*", "/*", "File", "recorded-spa").address,
        (request) => (webRequest(request) ? serveWeb(request) : refused),
      );
    }),
  );
}

// TODO: reconcile admitted trailing-slash navigation aliases without broadening API or recorded-Page fallback.
const webRequest = (request: HttpServerRequest.HttpServerRequest) => {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const pathname = new URL(
    decodeURIComponent(new URL(request.url, "http://host").pathname)
      .replaceAll("\\", "/")
      .replace(/\/{2,}/g, "/"),
    "http://host",
  ).pathname;
  return (
    ((request.headers.accept ?? "").includes("text/html") &&
      (pathname === "/" || !!appRouteByPath(pathname))) ||
    pathname.startsWith("/assets/") ||
    /^\/[^/]+\.(?:ico|svg|png|webmanifest|txt)$/.test(pathname) ||
    pathname === "/manifest.json"
  );
};
