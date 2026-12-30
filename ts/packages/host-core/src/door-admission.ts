import { ADMISSION_DOOR_KINDS, type AdmissionDoorKind } from "@pe/host-contracts/agent/product";
import { Context, Effect, Layer, Option } from "effect";
import type { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { writer } from "./identity.ts";
import type { RequestIdentityValue } from "./ports.ts";
import { Refused, type RunRegistry } from "./services.ts";

export { ADMISSION_DOOR_KINDS, type AdmissionDoorKind };

export interface RouteAdmissionEntry {
  readonly method: string;
  readonly path: string;
  readonly admission: AdmissionDoorKind;
}

const VALID_DOORS = new Set<string>(ADMISSION_DOOR_KINDS);

export function isAdmissionDoorKind(value: unknown): value is AdmissionDoorKind {
  return typeof value === "string" && VALID_DOORS.has(value);
}

function matchPathSpecificity(pattern: string, path: string): number {
  if (pattern === path) return 1_000_000 + pattern.length;
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    if (path.startsWith(prefix) || path === pattern.slice(0, -2)) return 100 + prefix.length;
    return -1;
  }
  if (pattern === "*") return 1;
  const patternParts = pattern.split("/");
  const pathParts = path.split("/");
  if (patternParts.length !== pathParts.length) return -1;
  let score = 10_000;
  for (let i = 0; i < patternParts.length; i++) {
    const part = patternParts[i]!;
    if (part.startsWith(":")) {
      if (!pathParts[i]) return -1;
      score += 1;
    } else if (part === pathParts[i]) {
      score += 100;
    } else {
      return -1;
    }
  }
  return score;
}

export function matchAdmissionDoor(
  entries: readonly RouteAdmissionEntry[],
  method: string,
  path: string,
): AdmissionDoorKind {
  const upper = method.toUpperCase();
  let bestScore = -1;
  let bestDoor: AdmissionDoorKind | undefined;
  for (const entry of entries) {
    const entryMethod = entry.method.toUpperCase();
    const methodScore =
      entryMethod === upper || (entryMethod === "GET" && upper === "HEAD")
        ? 2
        : entryMethod === "*"
          ? 1
          : 0;
    if (methodScore === 0) continue;
    const pathScore = matchPathSpecificity(entry.path, path);
    if (pathScore < 0) continue;
    const total = pathScore * 10 + methodScore;
    if (total > bestScore) {
      bestScore = total;
      bestDoor = entry.admission;
    }
  }
  return isAdmissionDoorKind(bestDoor) ? bestDoor : "writer";
}

export interface DoorRegistryService {
  readonly register: (entry: RouteAdmissionEntry) => void;
  readonly resolve: (method: string, path: string) => AdmissionDoorKind;
  readonly entries: () => readonly RouteAdmissionEntry[];
}

export class DoorRegistry extends Context.Service<DoorRegistry, DoorRegistryService>()(
  "pe/DoorRegistry",
) {
  static readonly layer = (initial: readonly RouteAdmissionEntry[] = []) =>
    Layer.sync(DoorRegistry, () => {
      const list: RouteAdmissionEntry[] = initial.map((entry) => ({
        method: entry.method,
        path: entry.path,
        admission: isAdmissionDoorKind(entry.admission) ? entry.admission : "writer",
      }));
      return DoorRegistry.of({
        register(entry) {
          const admission = isAdmissionDoorKind(entry.admission) ? entry.admission : "writer";
          const index = list.findIndex(
            (existing) => existing.method === entry.method && existing.path === entry.path,
          );
          if (index >= 0) list[index] = { method: entry.method, path: entry.path, admission };
          else list.push({ method: entry.method, path: entry.path, admission });
        },
        resolve(method, path) {
          return matchAdmissionDoor(list, method, path);
        },
        entries: () => list,
      });
    });
}

export const admitRequest: (
  admission: AdmissionDoorKind,
  identity: RequestIdentityValue,
  hasHistoryPoint: boolean,
) => Effect.Effect<void, Refused, RunRegistry> = Effect.fn("door.admitRequest")(function* (
  admission: AdmissionDoorKind,
  identity: RequestIdentityValue,
  hasHistoryPoint: boolean,
) {
  const tier: AdmissionDoorKind = isAdmissionDoorKind(admission) ? admission : "writer";
  const { caller } = identity;
  if (caller.kind === "service" || tier === "service") {
    if (caller.kind !== "service" || tier !== "service") {
      return yield* new Refused({
        next: { kind: "person" },
        problem: "grant.context-cannot-hold",
        status: 403,
        message: "This control requires the host service credential.",
      });
    }
    return;
  }
  if (tier === "public") {
    if (caller.kind === "anonymous" && hasHistoryPoint) {
      return yield* new Refused({
        next: { kind: "person" },
        problem: "context.missing",
        status: 401,
        message: "This request requires a caller context.",
      });
    }
    return;
  }
  if (caller.kind === "anonymous") {
    return yield* new Refused({
      next: { kind: "person" },
      problem: "context.missing",
      status: 401,
      message: "This request requires a caller context.",
    });
  }
  if (tier === "read") return;
  if (tier === "owner-local" && (caller.kind !== "human" || caller.via === "tailnet")) {
    return yield* new Refused({
      next: { kind: "person" },
      problem: "human.only",
      status: 403,
      message: "Updating this host requires its owner.",
    });
  }
  yield* writer(identity);
});

export function mountDoorRoute<E = never, R = never>(
  router: HttpRouter.HttpRouter,
  admission: AdmissionDoorKind,
  method: Parameters<HttpRouter.HttpRouter["add"]>[0],
  path: HttpRouter.PathInput,
  handler:
    | HttpServerResponse.HttpServerResponse
    | Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
    | ((
        request: HttpServerRequest.HttpServerRequest,
      ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>),
): Effect.Effect<
  void,
  never,
  | HttpRouter.Request.From<"Requires", Exclude<R, HttpRouter.Provided>>
  | HttpRouter.Request.From<"Error", E>
> {
  return Effect.gen(function* () {
    const registry = yield* Effect.serviceOption(DoorRegistry);
    if (Option.isSome(registry)) registry.value.register({ method, path, admission });
    yield* router.add(method, path, handler);
  });
}
