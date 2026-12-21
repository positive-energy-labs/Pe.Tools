import { parseContributionKey, type Caller, type DocumentKey } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import {
  credentialRegistry,
  diagnosticSecrets,
  reveal,
  type Secret,
} from "@pe/host-contracts/credential-read";
import { hostContextTokenPath } from "@pe/host-contracts/node/service-identity";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const hostCredentials = new Map<Secret, { readonly slot: string; cleanup?: () => void }>();
const RECENT_RETIRED_LIMIT = 256;
const retiredCredentials: string[] = [];
diagnosticSecrets.register(() => retiredCredentials);

function mintHostCredential(kind: "page-load" | "page-request" | "context"): Secret {
  const slot = `${kind}:${randomUUID()}`;
  const token = credentialRegistry.read(slot, () => randomBytes(32).toString("base64url"));
  hostCredentials.set(token, { slot });
  return token;
}

function retireHostCredential(token: Secret): void {
  const credential = hostCredentials.get(token);
  if (!credential) return;
  hostCredentials.delete(token);
  try {
    credential.cleanup?.();
  } finally {
    retiredCredentials.push(reveal(token));
    if (retiredCredentials.length > RECENT_RETIRED_LIMIT) retiredCredentials.shift();
    credentialRegistry.release(credential.slot, token);
  }
}

function expireHostCredential(token: Secret, delay: number, cleanup: () => void): void {
  const credential = hostCredentials.get(token);
  if (!credential) return;
  const timer = setTimeout(() => retireHostCredential(token), delay).unref();
  credential.cleanup = () => {
    clearTimeout(timer);
    cleanup();
  };
}

export const OPAQUE_ORIGIN = "null";

export const isAppPageFrame = (
  site: string | null | undefined,
  destination: string | null | undefined,
) => site === "same-origin" && destination === "iframe";

export const PAGE_LOAD_HEADER = "x-pe-page-load";
export const PAGE_LOAD_QUERY = "pe-page-load";

const PAGE_LOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_PAGE_LOADS = 256;

export type PageLoad = {
  readonly page: string;
  readonly target: DocumentKey | null;
  readonly view: {
    readonly id: string;
    readonly surface: "revit-strip" | "revit-pane";
    readonly session: string;
  } | null;
  readonly readOnly: boolean;
  readonly issuedAt: number;
  readonly lifetimeMs: number;
};

const pageLoads = new Map<Secret, PageLoad>();
const contexts = new Map<Secret, Caller>();

export function mintContext(caller: Caller): Secret {
  const token = mintHostCredential("context");
  contexts.set(token, caller);
  return token;
}

export function retireContext(token: Secret): void {
  contexts.delete(token);
  retireHostCredential(token);
}

export function contextCallerOf(rawHeader: string | undefined): Caller | undefined {
  const token = credentialRegistry.find(rawHeader);
  return token ? contexts.get(token) : undefined;
}

export function writeTerminalContext(rootPath: string, serviceName: string) {
  delete process.env[HOST_CONTEXT_VARIABLE];
  const token = mintContext({ kind: "human", via: "cli" });
  const path = hostContextTokenPath(rootPath, serviceName);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, reveal(token), { mode: 0o600 });
  return {
    retire() {
      try {
        if (existsSync(path) && readFileSync(path, "utf8") === reveal(token)) rmSync(path);
      } finally {
        retireContext(token);
      }
    },
  };
}

export function mintPageLoad(
  page: string,
  target: DocumentKey | null,
  now = Date.now(),
  view: PageLoad["view"] = null,
  readOnly = false,
) {
  const token = mintHostCredential("page-load");
  pageLoads.set(token, {
    page,
    target,
    view,
    readOnly,
    issuedAt: now,
    lifetimeMs: PAGE_LOAD_LIFETIME_MS,
  });
  expireHostCredential(token, PAGE_LOAD_LIFETIME_MS, () => pageLoads.delete(token));
  if (pageLoads.size > MAX_PAGE_LOADS) retireHostCredential(pageLoads.keys().next().value!);
  return token;
}

export function pageLoadOf(token: Secret | undefined, now = Date.now()): PageLoad | null {
  const load = token ? pageLoads.get(token) : undefined;
  if (!load || !token) return null;
  if (now - load.issuedAt < load.lifetimeMs) return load;
  retireHostCredential(token);
  return null;
}

const pageRoot = (page: string) => {
  const ref = parseContributionKey(page);
  if (ref?.kind !== "page") throw Error(`'${page}' is not a Page key`);
  return ref.packageId === "pages"
    ? `/pages/${ref.path}`
    : `/pages/${ref.packageId}--${ref.path.slice("pages/".length)}`;
};

export function mintPageDoor(page: string, initiator?: Extract<Caller, { kind: "pea" }>) {
  const caller: Caller = {
    kind: "page",
    page,
    ...(initiator && { initiator }),
  };
  const token = mintHostCredential("page-request");
  contexts.set(token, caller);
  return {
    token,
    caller,
    retire: () => retireContext(token),
  };
}

export const pairedDevice = (caller: Caller) => caller.kind === "external-mcp" && !!caller.device;

const PAGE_ASSET =
  /^\/pages\/[^/]+\/(?:[^/]+\/)*[^/]+\.(?:m?js|css|json|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm|txt|csv)$/i;

export function opaqueAdmitted(
  headers: Readonly<Record<string, string | undefined>>,
  path: string,
  method: string,
) {
  if (headers.origin !== OPAQUE_ORIGIN) return false;
  if (pageLoadOf(credentialRegistry.find(headers[PAGE_LOAD_HEADER]))) return true;
  return method === "GET" && PAGE_ASSET.test(new URL(path, "http://127.0.0.1").pathname);
}

export function loadOffItsPage(caller: Caller, pathname: string): string | null {
  if (caller.kind !== "page" || !caller.load) return null;
  const root = pageRoot(caller.page);
  return pathname === root || pathname.startsWith(`${root}/`)
    ? null
    : `This request carries the load of ${caller.page}, which works only under ${root}/.`;
}

export const pageCors: Readonly<Record<string, string>> = {
  "access-control-allow-origin": OPAQUE_ORIGIN,
  "access-control-expose-headers": "*",
  vary: "origin",
};

export const pagePreflight: Readonly<Record<string, string>> = {
  ...pageCors,
  "access-control-allow-methods": "*",
  "access-control-allow-headers": "*",
  "access-control-max-age": "600",
};
