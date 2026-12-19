import { resourceReadingSchema } from "@pe/product-catalog/contracts";
import { appRouteByPath, FEED_PATH } from "@pe/host-contracts/agent";
import { request, type IncomingMessage } from "node:http";
import { pipeline } from "node:stream/promises";
import { resolve } from "node:path";
import { matchPeRoute } from "@pe/product-catalog/catalog";
import { hostOpSafety } from "@pe/host-contracts/generated";
import {
  familyReads,
  scheduleReads,
  statelessReadRequest,
  type ReadingRequest,
} from "@pe/host-contracts/agent";
import type { Plugin, ProxyOptions } from "vite-plus";
import {
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
  hostProcessIdentity,
} from "@pe/host-contracts/contracts";
import { hostServiceName, checkoutRootFrom } from "@pe/host-contracts/node/service-identity";
import { checkoutRoot } from "./checkout-paths.ts";
import { normalizePePath } from "../host/src/pe-path.ts";

/** Web-only exception: borrow another checkout's reads, never its host lifecycle or writes. */
export function readHostCheckout(): string | undefined {
  const configured = process.env.PE_WEB_READ_HOST_CHECKOUT?.trim();
  if (!configured) return;
  const root = resolve(configured);
  if (checkoutRootFrom(root)?.toLowerCase() !== root.toLowerCase())
    throw Error("PE_WEB_READ_HOST_CHECKOUT must name a Pe.Tools checkout root.");
  const target = new URL(process.env.PE_TOOLS_HOST_BASE_URL ?? "");
  if (
    target.protocol !== "http:" ||
    target.hostname !== "127.0.0.1" ||
    target.pathname !== "/" ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  )
    throw Error("Read-only host must be an exact http://127.0.0.1:<port> origin.");
  return root;
}

function readHostRequest(method: string, url: string, body?: unknown): boolean {
  const path = new URL(url, "http://127.0.0.1").pathname;
  if (method === "POST" && path === "/call") {
    const call = body as { key?: unknown } | null;
    if (typeof call?.key !== "string" || !Object.hasOwn(hostOpSafety, call.key)) return false;
    const safety = hostOpSafety[call.key as keyof typeof hostOpSafety];
    return safety.effect === "Read";
  }
  if (method === "POST" && ["/family/readings", "/schedules/readings"].includes(path)) {
    const read = body as { key?: unknown; input?: { evaluate?: unknown } } | null;
    const key = read?.key;
    return (
      typeof key === "string" &&
      // The optional evaluation adapter calls a native apply preview, which can transact.
      !(path === "/family/readings" && read?.input?.evaluate === true) &&
      Object.hasOwn(path === "/family/readings" ? familyReads : scheduleReads, key)
    );
  }
  if (method === "POST" && path === "/pe/reads/value") {
    const parsed = statelessReadRequest.safeParse(body);
    if (!parsed.success) return false;
    if (parsed.data.read === "host.resource") {
      const resource = resourceReadingSchema.safeParse(parsed.data.args);
      return resource.success && readsOnly([resource.data]);
    }
    return true;
  }
  if (method !== "GET") return false;
  return (
    matchPeRoute(method, path)?.route.permission === "read" ||
    [
      FEED_PATH,
      "/host/status",
      "/ops",
      "/captures",
      "/captures/",
      "/family/readings",
      "/families/readings",
    ].includes(path) ||
    /^\/captures\/[0-9a-f]{64}\.png$/.test(path)
  );
}

// This read adapter performs temporary family placement; neither GET nor POST is a safety signal.
const readsOnly = (requests: ReadingRequest[]) =>
  requests.every(
    (request) =>
      request.kind !== "families-matrix" ||
      readHostRequest("POST", "/call", { key: "revit.matrix.loaded-families" }),
  );

export function checkoutServiceName(): string {
  const base = hostServiceName("dev", readHostCheckout() ?? checkoutRoot);
  const serviceName = process.env[hostProcessIdentity.serviceNameVariable]?.trim() || base;
  if (serviceName !== base && serviceName !== `${base}-no-revit`)
    throw new Error("Dev frontend and host must belong to the same checkout.");
  return serviceName;
}

const API_ONLY_PREFIX_DOORS = [
  "call",
  "events",
  "feed",
  "schemas",
  "host",
  "pe",
  "mcp",
  "demo",
  "captures",
  "pages",
] as const;

/** Dual document + JSON API prefix doors: app navigation enters Vite, API calls hit the host. */
const DUAL_PREFIX_DOORS = ["ops"] as const;

/**
 * Non-app prefix doors excluded from SPA navigation and intercepted in borrowed mode,
 * but not broadly proxied by Vite (only exact `/actions` subpaths below are proxied).
 */
const NON_APP_EXTRA_PREFIX_DOORS = ["admin", "actions"] as const;

const PROXY_ACTION_SUBPATHS = ["recover", "resume", "cancel"] as const;

/** API-only reading doors under document-owned route prefixes (`/family`, `/families`, `/schedules`). */
const API_ONLY_READING_DOORS = [
  "family/readings",
  "families/readings",
  "schedules/readings",
] as const;

const READING_DOOR_ROOT_PREFIXES = ["family", "families", "schedules"] as const;

const prefixDoorPattern = (doors: readonly string[]) => `^/(?:${doors.join("|")})(?:/|\\?|$)`;

const exactDoorPattern = (doors: readonly string[]) => `^/(?:${doors.join("|")})(?:\\?|$)`;

// T3's document namespace and the root-relative HTTP and WebSocket doors its browser uses.
const T3_DOOR_PATTERN = [
  prefixDoorPattern(["_t3", "api", "ws"]),
  exactDoorPattern(["\\.well-known/t3/environment"]),
].join("|");
const T3_DOOR_RE = new RegExp(T3_DOOR_PATTERN);

const NON_APP_NAVIGATION_DOOR_RE = new RegExp(
  [
    prefixDoorPattern([...API_ONLY_PREFIX_DOORS, ...NON_APP_EXTRA_PREFIX_DOORS]),
    exactDoorPattern(API_ONLY_READING_DOORS),
    T3_DOOR_PATTERN,
  ].join("|"),
);

const BORROWED_HOST_DOOR_RE = new RegExp(
  [
    prefixDoorPattern([
      ...API_ONLY_PREFIX_DOORS,
      ...DUAL_PREFIX_DOORS,
      ...NON_APP_EXTRA_PREFIX_DOORS,
      ...READING_DOOR_ROOT_PREFIXES,
    ]),
    T3_DOOR_PATTERN,
  ].join("|"),
);

const DEV_HOST_PROXY_PATTERN = [
  prefixDoorPattern([...API_ONLY_PREFIX_DOORS, ...DUAL_PREFIX_DOORS]),
  `^/actions(?:/(?:${PROXY_ACTION_SUBPATHS.join("|")}))?(?:\\?|$)`,
  exactDoorPattern(API_ONLY_READING_DOORS),
].join("|");

function hasValidCheckoutMarker(
  req: Pick<IncomingMessage, "headers" | "url">,
  authority: string,
): boolean {
  const serviceName = checkoutServiceName();
  const header = req.headers[HOST_RUNTIME_SERVICE_HEADER];
  const query = new URL(req.url ?? "/", `http://${authority}`).searchParams.getAll(
    HOST_RUNTIME_SERVICE_QUERY,
  );
  return (
    (header === undefined || header === serviceName) &&
    query.every((value) => value === serviceName)
  );
}

function isCheckoutRequest(
  req: Pick<IncomingMessage, "headers" | "url"> & {
    socket: Pick<IncomingMessage["socket"], "localPort">;
  },
): boolean {
  const authority = `127.0.0.1:${req.socket.localPort}`;
  return (
    hasValidCheckoutMarker(req, authority) &&
    req.headers.host === authority &&
    // A Page runs on an opaque origin (ADR 0062 rule 7), so its doors arrive as `Origin: null`. This
    // ingress passes it through unchanged and the host decides: the Page its live load names, or
    // refused. The authority check above still stops a rebound name.
    (req.headers.origin === undefined ||
      req.headers.origin === "null" ||
      req.headers.origin === `http://${authority}`)
  );
}

function isCheckoutT3Request(req: IncomingMessage): boolean {
  if (!isCheckoutRequest(req) || req.headers.origin === "null") return false;
  // Keep a path routed as T3 inside T3's namespace after the backend normalizes it.
  const base = "http://127.0.0.1";
  const flatten = (path: string) => path.replaceAll("\\", "/").replace(/\/{2,}/g, "/");
  try {
    const raw = req.url?.split(/[?#]/, 1)[0] ?? "/";
    const decoded = decodeURIComponent(new URL(flatten(raw), base).pathname);
    const path = new URL(flatten(decoded).replace(/[?#]/g, encodeURIComponent), base).pathname;
    if (!T3_DOOR_RE.test(path)) return false;
  } catch {
    return false;
  }
  if (req.headers.upgrade !== undefined) return req.headers.origin === `http://${req.headers.host}`;
  const site = req.headers["sec-fetch-site"];
  return site === "same-origin" || (site === "none" && ["GET", "HEAD"].includes(req.method ?? ""));
}

function localhostRedirectLocation(
  req: Pick<IncomingMessage, "method" | "headers" | "url"> & {
    socket: Pick<IncomingMessage["socket"], "localPort">;
  },
): string | undefined {
  const localPort = req.socket.localPort;
  if (!localPort) return undefined;
  const localhostAuthority = `localhost:${localPort}`;
  if (req.headers.host !== localhostAuthority) return undefined;
  if (req.headers.upgrade !== undefined) return undefined;
  const fetchDest = req.headers["sec-fetch-dest"];
  if (fetchDest !== undefined && fetchDest !== "document") return undefined;
  if (!isAppNavigation(req)) return undefined;
  if (req.headers.origin !== undefined && req.headers.origin !== `http://${localhostAuthority}`)
    return undefined;
  if (!hasValidCheckoutMarker(req, localhostAuthority)) return undefined;
  const parsed = new URL(req.url ?? "/", `http://127.0.0.1:${localPort}`);
  return `http://127.0.0.1:${localPort}${parsed.pathname}${parsed.search}`;
}

/** Vite is a local checkout frontend, never a second tailnet ingress. */
export function checkoutIngress(): Plugin {
  const install: NonNullable<Plugin["configureServer"]> = (server) => {
    server.middlewares.use(async (req, res, next) => {
      await checkoutMiddleware(req, res, next);
    });
  };
  return {
    name: "pe:checkout-ingress",
    configureServer: install,
    configurePreviewServer: install as Plugin["configurePreviewServer"],
  };
}

/** API and document paths overlap; only real document requests enter the app shell. */
function isAppNavigation(req: Pick<IncomingMessage, "method" | "headers" | "url">) {
  return (
    req.method === "GET" &&
    (req.headers["sec-fetch-mode"] === "navigate" || req.headers.accept?.includes("text/html")) &&
    !NON_APP_NAVIGATION_DOOR_RE.test(req.url ?? "")
  );
}

async function checkoutMiddleware(
  req: IncomingMessage,
  res: import("node:http").ServerResponse,
  next: (error?: unknown) => void,
) {
  if (!isCheckoutRequest(req)) {
    const redirect = localhostRedirectLocation(req);
    if (redirect) {
      res.statusCode = 307;
      res.setHeader("location", redirect);
      res.end();
      return;
    }
    res.statusCode = 403;
    res.end("Use the exact checkout frontend origin, or the installed Share switch.");
    return;
  }
  const target = process.env[hostProcessIdentity.hostBaseUrlVariable];
  const readOnly = readHostCheckout() !== undefined;
  const navigation = isAppNavigation(req);
  // Vite and TanStack keep headers set before them, so the Activity document leaves with its policy,
  // judged on the Host's own admission path so `/activity/` and `/%61ctivity` resolve as it does.
  const documentPath = navigation ? normalizePePath(req.url) : null;
  const referrerPolicy = documentPath && appRouteByPath(documentPath)?.referrerPolicy;
  if (referrerPolicy) res.setHeader("referrer-policy", referrerPolicy);
  // This middleware owns every host door in borrowed mode, before Vite's general proxy.
  if (readOnly && !navigation && BORROWED_HOST_DOOR_RE.test(req.url ?? "")) {
    try {
      let body: string | undefined;
      if (
        req.method === "POST" &&
        ["/call", "/family/readings", "/schedules/readings", "/pe/reads/value"].includes(
          new URL(req.url!, target).pathname,
        )
      ) {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += Buffer.byteLength(chunk);
          // Whole-building reads enumerate element ids (Chadds exceeds 64 KiB); admission still
          // checks generated read-only operation metadata before anything reaches the host.
          if (bytes > 1_048_576) throw Error("Read request exceeds 1 MiB.");
          chunks.push(Buffer.from(chunk));
        }
        body = Buffer.concat(chunks).toString("utf8");
      }
      if (!readHostRequest(req.method ?? "GET", req.url!, body ? JSON.parse(body) : undefined)) {
        res.statusCode = 403;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: "read-only-frontend",
              message:
                "This frontend borrows host reads only. Writes and host lifecycle are disabled.",
            },
          }),
        );
        return;
      }
      const headers = new Headers({ [HOST_RUNTIME_SERVICE_HEADER]: checkoutServiceName() });
      for (const [key, value] of Object.entries(req.headers))
        if (
          typeof value === "string" &&
          ![
            "host",
            "origin",
            "referer",
            "connection",
            "content-length",
            "accept-encoding",
          ].includes(key)
        )
          headers.set(key, value);
      // The app's own reads cross as the host's origin; a Page's keep `Origin: null`, which with
      // its load is how the host names a Page (ADR 0062 rule 7). Rewriting it would make the Page
      // an anonymous browser request, and a person-shaped one if a Page ever carried a cookie.
      headers.set("origin", req.headers.origin === "null" ? "null" : new URL(target!).origin);
      if (req.headers.referer)
        headers.set("referer", new URL(new URL(req.headers.referer).pathname, target).href);
      res.setTimeout(0);
      const controller = new AbortController();
      res.on("close", () => controller.abort());
      // Node fetch has its own response-header deadline. Borrowed native reads obey the same
      // reader-owned lifetime as the normal proxy, so use the socket transport without a timer.
      const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
        const outgoing = request(
          new URL(req.url!, target),
          {
            method: req.method,
            headers: Object.fromEntries(headers),
            signal: controller.signal,
          },
          resolve,
        );
        outgoing.setTimeout(0);
        outgoing.once("error", reject);
        outgoing.end(body);
      });
      res.statusCode = upstream.statusCode ?? 502;
      for (const [key, value] of Object.entries(upstream.headers)) {
        if (
          value !== undefined &&
          !["content-encoding", "content-length", "transfer-encoding", "set-cookie"].includes(key)
        )
          res.setHeader(key, value);
      }
      await pipeline(upstream, res);
    } catch (error) {
      if (res.destroyed) return;
      if (!res.headersSent) res.statusCode = 502;
      res.end(error instanceof Error ? error.message : "Borrowed host read failed.");
    }
    return;
  }
  if (target && navigation) {
    // Vite serves the SPA document. Its navigation must visit the host's existing human mint.
    const headers = new Headers({ [HOST_RUNTIME_SERVICE_HEADER]: checkoutServiceName() });
    for (const key of [
      "accept",
      "origin",
      "referer",
      "cookie",
      "sec-fetch-mode",
      "sec-fetch-dest",
      "sec-fetch-site",
    ]) {
      const value = req.headers[key];
      if (typeof value === "string") headers.set(key, value);
    }
    if (readOnly) {
      headers.set("origin", new URL(target).origin);
      headers.delete("referer");
    }
    try {
      const minted = await fetch(new URL("/", target), {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      const cookie = minted.headers.get("set-cookie");
      await minted.body?.cancel();
      if (!cookie) throw Error("The host did not mint this browser session.");
      res.setHeader("set-cookie", cookie);
    } catch (error) {
      res.statusCode = 503;
      res.end(
        error instanceof Error ? error.message : "The host could not mint this browser session.",
      );
      return;
    }
  }
  next();
}

/** TanStack owns Pe documents and server-function routes. T3 serves its own browser surface. */
export function devHostProxy(target: string): Record<string, ProxyOptions> {
  const serviceName = checkoutServiceName();
  const proxy: ProxyOptions = {
    target,
    ws: true,
    // A native read has no response deadline; the downstream reader owns its lifetime.
    timeout: 0,
    proxyTimeout: 0,
    configure(proxy) {
      // Bind each request, not a prior health probe: the port can change owners between them.
      proxy.on("proxyReq", (outgoing, _req, response) => {
        outgoing.setHeader(HOST_RUNTIME_SERVICE_HEADER, serviceName);
        // A completed POST body is not a departed reader. Watch the response socket.
        response.once("close", () => {
          if (!response.writableFinished) outgoing.destroy();
        });
      });
      proxy.on("proxyReqWs", (outgoing, req, socket) => {
        const admitted = T3_DOOR_RE.test(req.url ?? "")
          ? isCheckoutT3Request(req)
          : isCheckoutRequest(req);
        if (!readHostCheckout() && admitted) {
          outgoing.setHeader(HOST_RUNTIME_SERVICE_HEADER, serviceName);
          return;
        }
        outgoing.destroy();
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      });
    },
    // /ops is both a document and a JSON API. Sending document navigation
    // to the backend would redirect back here forever.
    bypass(req, res) {
      // Pe binds its own requests to the compiled runtime. T3 uses its own browser session
      // on the same checkout origin, including after the marked Pe sign-in redirects into it.
      if (T3_DOOR_RE.test(req.url ?? "")) {
        if (isCheckoutT3Request(req)) return;
        if (res) {
          res.statusCode = 403;
          res.end("Use the exact checkout frontend origin to open T3.");
        }
        return false;
      }
      if (isAppNavigation(req)) return req.url;
      // A Page navigation and its <script>/<link>/<img> loads cannot carry a header. The host
      // writes its own marker into the pe.js it serves, so every door a Page calls is marked.
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        /^\/pages(?:\/|\?|$)/.test(req.url ?? "") &&
        ["document", "iframe", "script", "style", "image", "font"].includes(
          String(req.headers["sec-fetch-dest"]),
        )
      )
        return;
      // A Page's CORS preflight cannot carry the marker either; it grants nothing, and the
      // request it clears still needs the marker here.
      if (req.method === "OPTIONS" && req.headers["access-control-request-method"]) return;
      if (
        (req.headers.origin || req.headers["sec-fetch-site"]) &&
        !req.headers[HOST_RUNTIME_SERVICE_HEADER] &&
        !new URL(req.url ?? "/", target).searchParams.has(HOST_RUNTIME_SERVICE_QUERY)
      ) {
        if (res) {
          res.statusCode = 403;
          res.end(
            "This browser page has no checkout runtime owner. Reload from the checkout frontend.",
          );
        } else req.socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return false;
      }
    },
  };
  return {
    [DEV_HOST_PROXY_PATTERN]: { ...proxy, changeOrigin: true },
    // T3 validates its browser cookie against the request origin, including on WebSocket upgrade.
    [T3_DOOR_PATTERN]: proxy,
  };
}
