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

export function resolveWebRoot(
  config: Pick<DesktopHostConfigValue, "lane" | "executablePath"> = resolveDesktopHostConfig(),
): string | null {
  const bundled = join(dirname(config.executablePath), "web", "client");
  return process.env.PE_TOOLS_WEB_DIST?.trim() || (config.lane === "installed" ? bundled : null);
}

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
          return HttpServerResponse.setHeader(
            response,
            "cache-control",
            immutable ? "public, max-age=31536000, immutable" : "no-cache",
          );
        });
      if (!refused) return HttpRouter.add("GET", "/*", serveWeb);
      return HttpRouter.add(
        ...requireHostMount("*", "/*", "File", "recorded-spa").address,
        (request) => (webRequest(request) ? serveWeb(request) : refused),
      );
    }),
  );
}

// TODO: 2026-12-21 Resolve trailing-slash aliases without extending SPA fallback to API or recorded Page paths.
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
