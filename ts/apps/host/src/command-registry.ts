import { FEED_PATH } from "@pe/host-contracts/agent";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import type { AdmissionDoorKind, RouteAdmissionEntry } from "@pe/host-core";
import { isPeRouteId, matchPeRoute, peRoutes } from "@pe/product-catalog/catalog";
import type { HttpRouter } from "effect/http";
type HostDoorKind = "Reading" | "Act" | "Command" | "File";

const routeKinds: Readonly<Partial<Record<keyof typeof peRoutes, HostDoorKind>>> = {
  "work.apply": "Act",
  "actions.admit": "Command",
  "blobs.put": "File",
  "operation.call": "Command",
  "page.publish": "Command",
};

const peRouteAdmissions: Readonly<Partial<Record<keyof typeof peRoutes, AdmissionDoorKind>>> = {
  "builds.list": "read",
  "builds.get": "read",
  "targets.resolve": "read",
  "operation.call": "read",
  "work.apply": "writer",
  "reads.value": "public",
  "turn.element-names": "public",
  "pages.capture": "public",
};

function peRouteAdmission(id: keyof typeof peRoutes): AdmissionDoorKind {
  const explicit = peRouteAdmissions[id];
  if (explicit) return explicit;
  const route = peRoutes[id];
  if ("admission" in route && typeof route.admission === "string") {
    return route.admission as AdmissionDoorKind;
  }
  return route.method === "GET" ? "public" : "writer";
}

const routePolicy = (route: (typeof peRoutes)[keyof typeof peRoutes]) =>
  "policy" in route ? route.policy : route.axes;
function sealPeDoor(id: keyof typeof peRoutes, expected?: HostDoorKind) {
  const route = peRoutes[id];
  const entry = routePolicy(route);
  if (!entry) throw Error(`Unsealed host route: ${id}`);
  const linkedRead = entry.effect === "Read" || entry.effect === "TransactRead";
  const kind =
    routeKinds[id] ?? (route.format === "asset" ? "File" : linkedRead ? "Reading" : "Act");
  expected ??= kind;
  const isRead = linkedRead;
  if (kind !== "File" && ((kind === "Reading") !== isRead || (expected === "Reading") !== isRead)) {
    const article = expected === "Act" ? "an" : "a";
    throw Error(`Host route '${id}' declares ${entry.effect} for ${article} ${expected}`);
  }
  if (kind !== expected)
    throw Error(`Host route '${id}' declares a ${kind}, expected a ${expected}`);
  return { id, ...route, kind, admission: peRouteAdmission(id) };
}

export function hostDoor(id: string, kind: HostDoorKind) {
  if (!isPeRouteId(id)) throw Error(`Undeclared host route '${id}'`);
  return sealPeDoor(id, kind);
}

type LocalMount = {
  readonly method: Parameters<HttpRouter.HttpRouter["add"]>[0];
  readonly path: HttpRouter.PathInput;
  readonly kind: HostDoorKind;
  readonly admission: AdmissionDoorKind;
  readonly surface?: "recorded-spa";
};

function localMounts(): readonly LocalMount[] {
  return [
    { method: "GET", path: FEED_PATH, kind: "Reading", admission: "public" },
    { method: "GET", path: "/pe/history", kind: "Reading", admission: "read" },
    { method: "POST", path: "/pe/history", kind: "Act", admission: "writer" },
    { method: "GET", path: "/families/readings", kind: "Reading", admission: "public" },
    { method: "*", path: "/family/readings", kind: "Reading", admission: "public" },
    { method: "POST", path: "/schedules/readings", kind: "Reading", admission: "public" },
    { method: "*", path: "/pages/*", kind: "File", admission: "public" },
    { method: "GET", path: "/captures/*", kind: "File", admission: "public" },
    { method: "GET", path: "/captures/:asset", kind: "File", admission: "public" },
    { method: "POST", path: "/captures/revit-window", kind: "Reading", admission: "public" },
    { method: "GET", path: "/pe/pod-icons/*", kind: "File", admission: "public" },
    { method: "GET", path: "/pe/revit-command-icons/:asset", kind: "File", admission: "public" },
    { method: "GET", path: "/instances/readings", kind: "Reading", admission: "public" },
    { method: "GET", path: "/schemas/settings/*", kind: "Reading", admission: "public" },
    { method: "GET", path: hostProcessIdentity.healthPath, kind: "Reading", admission: "public" },
    { method: "GET", path: "/host/install", kind: "Reading", admission: "public" },
    { method: "GET", path: "/*", kind: "Reading", admission: "public" },
    { method: "*", path: "/*", kind: "Reading", admission: "writer" },
    { method: "*", path: "/*", kind: "File", surface: "recorded-spa", admission: "writer" },
    { method: "*", path: "/schemas/settings/*", kind: "Reading", admission: "writer" },
    { method: "*", path: "/host/install", kind: "Reading", admission: "writer" },
    { method: "GET", path: "/host/update", kind: "Reading", admission: "public" },
    { method: "POST", path: "/host/update/automatic", kind: "Act", admission: "owner-local" },
    { method: "POST", path: "/host/update", kind: "Command", admission: "owner-local" },
    { method: "POST", path: hostProcessIdentity.shutdownPath, kind: "Act", admission: "service" },
    { method: "POST", path: "/admin/window", kind: "Act", admission: "service" },
    { method: "POST", path: "/api/revit/receipts", kind: "Act", admission: "public" },
    { method: "POST", path: "/api/revit/observations", kind: "Act", admission: "writer" },
    { method: "GET", path: "/find", kind: "Reading", admission: "public" },
    {
      method: "GET",
      path: "/.well-known/oauth-protected-resource/pe/mcp",
      kind: "Reading",
      admission: "public",
    },
    { method: "*", path: "/pe/mcp", kind: "Command", admission: "writer" },
    { method: "GET", path: "/pe/bridge", kind: "Reading", admission: "public" },
    { method: "*", path: "/demo/instances/*", kind: "Act", admission: "writer" },
  ] as const;
}

export function declaredDoorAdmissions(): readonly RouteAdmissionEntry[] {
  const entries: RouteAdmissionEntry[] = [];
  for (const mount of localMounts()) {
    if (mount.surface) continue;
    if (mount.method === "*" && mount.path === "/pages/*") {
      entries.push({ method: "GET", path: mount.path, admission: "public" });
      entries.push({ method: "*", path: mount.path, admission: "writer" });
      continue;
    }
    if (mount.method === "*" && mount.path === "/demo/instances/*") {
      entries.push({ method: "GET", path: mount.path, admission: "public" });
      entries.push({ method: "*", path: mount.path, admission: "writer" });
      continue;
    }
    entries.push({ method: mount.method, path: mount.path, admission: mount.admission });
  }
  for (const id of Object.keys(peRoutes) as (keyof typeof peRoutes)[]) {
    const route = peRoutes[id];
    if (typeof route?.method !== "string" || typeof route?.path !== "string") continue;
    entries.push({
      method: route.method,
      path: route.path,
      admission: peRouteAdmission(id),
    });
  }
  return entries;
}

function peMountId(method: string, path: string) {
  const match = matchPeRoute(method, path);
  if (match?.route.path !== path) throw Error(`Undeclared host route: ${method} ${path}`);
  return match.id;
}

export function requirePeMount(method: string, path: string, expected?: HostDoorKind) {
  return sealPeDoor(peMountId(method, path), expected);
}

export function requireHostMount(
  method: Parameters<HttpRouter.HttpRouter["add"]>[0],
  path: Parameters<HttpRouter.HttpRouter["add"]>[1],
  expected: HostDoorKind,
  surface?: "recorded-spa",
) {
  if (!expected) throw Error(`Host route ${method} ${path} needs a mount kind`);
  const local = localMounts().find(
    (route) => route.method === method && route.path === path && route.surface === surface,
  );
  if (!local) {
    if (surface) throw Error(`Undeclared host route: ${surface} ${method} ${path}`);
    return { ...requirePeMount(method, path, expected), address: [method, path] as const };
  }
  if (local.kind !== expected) {
    const article = local.kind === "Act" ? "an" : "a";
    throw Error(
      `Host route ${method} ${path} declares ${article} ${local.kind}, expected ${expected}`,
    );
  }
  return {
    method,
    path,
    kind: local.kind,
    admission: local.admission,
    address: [method, path] as const,
  };
}
