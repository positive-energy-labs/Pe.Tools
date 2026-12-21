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
import { refusalJson } from "./http-problems.ts";
import { normalizePePath } from "./pe-path.ts";

export type DoorPermission = PeRoutePermission | "service" | "mcp";

function requestPermission(pathname: string, method: string): DoorPermission {
  if (
    method === "POST" &&
    (pathname === "/schedules/readings" ||
      pathname === "/family/readings" ||
      pathname === "/captures/revit-window" ||
      pathname === "/api/revit/receipts")
  )
    return "read";
  if (method === "POST" && pathname === "/pe/do") return "operation";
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
      if (caller.kind === "anonymous" && pathname !== "/call") {
        return yield* refuse("context.missing", 401, "anonymous callers cannot use this door.");
      }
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

    if (method !== "GET") yield* writer(identity);
  });

export const doorPermissionMiddleware = HttpRouter.middleware(
  (handler) =>
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const identity = yield* RequestIdentity;
      const pathname = normalizePePath(req.originalUrl) ?? req.url.split("?")[0] ?? "/";
      const permission = requestPermission(pathname, req.method);
      const admission = yield* Effect.result(
        admitDoorPermission(identity, permission, req.method, pathname),
      );
      if (admission._tag === "Failure")
        return HttpServerResponse.jsonUnsafe(...refusalJson("permission", admission.failure));
      return yield* handler;
    }),
  { global: true },
);
