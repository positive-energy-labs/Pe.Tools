/**
 * Single declared permission table and door middleware for every Pe HTTP & in-process mount (P-062).
 *
 * Every mount (whether `pe`-owned, `gateway`, `pages`, `plugins`, `admin`, `update`, or `history`)
 * passes through ONE central permission check before its handler runs, so no mount can silently
 * forget to check `RequestIdentity`, `readOnly`, or `RunRegistry`.
 */
import { PE_MCP_PATH } from "@pe/host-contracts/contracts";
import type { PeRoutePermission } from "@pe/host-contracts/pe-api";
import {
  Refused,
  RequestIdentity,
  RunRegistry,
  writer,
  type RequestIdentityValue,
} from "@pe/host-core";
import { matchPeRoute } from "@pe/product-catalog/catalog";
import { Effect } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { nativeReadResolveEndpoint } from "../../../packages/host-contracts/src/agent/native-read-endpoint.ts";
import { refusalHeaders } from "./gateway-catalog.ts";
import { normalizePePath } from "./pe-path.ts";

export type DoorPermission = PeRoutePermission | "service" | "mcp";

/**
 * The declared permission for one `(pathname, method)` mount.
 * `peRoutes` owns product permissions; protocol, admin, update, and history doors sit beside it.
 */
function requestPermission(pathname: string, method: string): DoorPermission {
  if (method === nativeReadResolveEndpoint.method && pathname === nativeReadResolveEndpoint.path)
    return "read";
  // Read-only POST endpoints declared as `kind: "Reading"` in `command-registry.ts`, plus the
  // direct-loopback SDK receipt producer (which enforces its own socket + fleet-process custody).
  if (
    method === "POST" &&
    (pathname === "/schedules/readings" ||
      pathname === "/family/readings" ||
      pathname === "/captures/revit-window" ||
      pathname === "/api/revit/receipts")
  )
    return "read";
  // `pathname` is normalized once; never double-decode route params.
  const declared = matchPeRoute(method === "HEAD" ? "GET" : method, pathname, {
    decodeParams: false,
  });
  if (declared) return declared.route.permission;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return "read";
  if (pathname === PE_MCP_PATH || pathname.startsWith(`${PE_MCP_PATH}/`)) return "mcp";
  if (pathname === "/admin/shutdown" || pathname === "/admin/window") return "service";
  if (method === "POST" && (pathname === "/host/update" || pathname === "/host/update/automatic"))
    return "admin";
  if (method === "POST" && pathname === "/pe/history") return "human-or-pea";
  return "caller";
}

/**
 * Enforces the declared permission for one request before its handler runs.
 * Every mutating route requires a `Writer` (refusing read-only clients and stopped Pea runs).
 */
const admitDoorPermission = (
  identity: RequestIdentityValue,
  permission: DoorPermission,
  method: string,
  pathname: string,
): Effect.Effect<void, Refused, RunRegistry> =>
  Effect.gen(function* () {
    const door = `${method} ${pathname}`;
    const refuse = (problem: string, status: number, message: string) =>
      Effect.fail(new Refused({ problem, status, message: `Refused at ${door}: ${message}` }));

    if (permission === "read" || permission === "mcp") return;
    const { caller } = identity;

    if (permission === "service") {
      if (caller.kind !== "service") {
        return yield* refuse(
          "grant.context-cannot-hold",
          403,
          "this control requires the host service credential.",
        );
      }
      return;
    }

    if (caller.kind === "service") {
      return yield* refuse(
        "grant.context-cannot-hold",
        403,
        "service credentials are valid only on /admin/shutdown and /admin/window.",
      );
    }

    if (permission === "operation") {
      // Add-in loopback callbacks reach `/call` anonymously (`admitAnonymousCall` filters by key).
      // Page doors (`/pages/:slug/call` and `/pages/:slug/act`) and `/actions` never admit anonymous.
      if (caller.kind === "anonymous" && pathname !== "/call") {
        return yield* refuse("context.missing", 401, "anonymous callers cannot use this door.");
      }
      // `/actions` directly requires a live Writer; `/pages/:slug/act` forwards through `cross(...)`
      // onto `/actions` with `readOnly: identity?.readOnly ?? true` so the page door cannot escalate.
      if (pathname === "/actions") {
        yield* writer(identity);
      }
      return;
    }

    if (caller.kind === "anonymous") {
      return yield* refuse("context.missing", 401, "anonymous callers are read-only.");
    }

    if (permission === "human" || permission === "admin") {
      if (caller.kind !== "human") {
        return yield* refuse(
          "human.only",
          403,
          `this route is ${permission === "admin" ? "owner-only" : "human-only"}; ${caller.kind} calls are refused.`,
        );
      }
      if (method !== "GET") yield* writer(identity);
      return;
    }

    if (permission === "human-or-pea" || permission === "grant") {
      if (caller.kind !== "human" && caller.kind !== "pea") {
        return yield* refuse("human.only", 403, "only a human or Pea may act here.");
      }
      if (method !== "GET") yield* writer(identity);
      return;
    }

    // `permission === "caller"`: identified caller; non-GET requires a writable identity (`Writer`).
    if (method !== "GET") yield* writer(identity);
  });

/**
 * Global router middleware enforcing `requestPermission` + `admitDoorPermission` on EVERY route
 * mounted on the inner router (both external HTTP requests and in-process `inProc` calls).
 */
export const doorPermissionMiddleware = HttpRouter.middleware(
  (handler) =>
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const identity = yield* RequestIdentity;
      const pathname = normalizePePath(req.originalUrl) ?? req.url.split("?")[0] ?? "/";
      const permission = requestPermission(pathname, req.method);
      const refusal = yield* admitDoorPermission(identity, permission, req.method, pathname).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error)),
      );
      if (refusal) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: refusal.message,
            refusal: { code: refusal.problem, detail: refusal.message },
          },
          { status: refusal.status, headers: refusalHeaders(refusal.problem) },
        );
      }
      return yield* handler;
    }),
  { global: true },
);
