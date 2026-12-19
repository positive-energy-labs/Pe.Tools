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

/** What a sandboxed document's requests carry as `Origin`: a Page's, since every Page is sandboxed. */
export const OPAQUE_ORIGIN = "null";

/** Cookies span loopback ports. Only a same-origin iframe is the person's app framing a Page. */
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
type CallerContext =
  | { readonly caller: Caller; readonly localOwner?: never }
  | { readonly caller: { readonly kind: "human"; readonly via: "cli" }; readonly localOwner: true };
const contexts = new Map<Secret, CallerContext>();

/** A caller alone carries no evidence of local access. */
export function mintContext(caller: Caller): Secret {
  const token = mintHostCredential("context");
  contexts.set(token, { caller });
  return token;
}

export function retireContext(token: Secret): void {
  contexts.delete(token);
  retireHostCredential(token);
}

/** Resolve a host-minted caller context token presented on `x-pe-context`. */
export function contextOf(rawHeader: string | undefined): CallerContext | undefined {
  const token = credentialRegistry.find(rawHeader);
  return token ? contexts.get(token) : undefined;
}

/** Write the local CLI terminal context token beside the host's service receipt. */
export function writeTerminalContext(rootPath: string, serviceName: string) {
  // The host never calls itself under a context it inherited from the shell that started it.
  delete process.env[HOST_CONTEXT_VARIABLE];
  const token = mintHostCredential("context");
  contexts.set(token, { caller: { kind: "human", via: "cli" }, localOwner: true });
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

/** Mint the load of one served Page document; its token goes into that document only. */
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

/** The live load a token names, or null. */
export function pageLoadOf(token: Secret | undefined, now = Date.now()): PageLoad | null {
  const load = token ? pageLoads.get(token) : undefined;
  if (!load || !token) return null;
  if (now - load.issuedAt < load.lifetimeMs) return load;
  retireHostCredential(token);
  return null;
}

/** The path a page key owns (`page:@pages/<slug>` or `page:@<pod>/pages/<page>`): its doors live under it. */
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
  contexts.set(token, { caller });
  return {
    token,
    caller,
    retire: () => retireContext(token),
  };
}

/** An MCP client a person paired in Sharing settings: it carries the device it was paired as. */
export const pairedDevice = (caller: Caller) => caller.kind === "external-mcp" && !!caller.device;

/** A Page's own static file: what a module script or stylesheet it imports reads, with no token. */
const PAGE_ASSET =
  /^\/pages\/[^/]+\/(?:[^/]+\/)*[^/]+\.(?:m?js|css|json|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm|txt|csv)$/i;

/**
 * An opaque origin this host admits (ADR 0062): a live Page load this host minted, or a plain read
 * of a Page's static file. Any other opaque origin is another site's sandbox.
 */
export function opaqueAdmitted(
  headers: Readonly<Record<string, string | undefined>>,
  path: string,
  method: string,
) {
  if (headers.origin !== OPAQUE_ORIGIN) return false;
  if (pageLoadOf(credentialRegistry.find(headers[PAGE_LOAD_HEADER]))) return true;
  return method === "GET" && PAGE_ASSET.test(new URL(path, "http://127.0.0.1").pathname);
}

/**
 * ADR 0062 rule 3: a load names its Page only on that Page's own paths. Anywhere else (`/call`,
 * `/pe/resources`, another Page) the request is refused, never read as that Page or as no one.
 */
export function loadOffItsPage(caller: Caller, pathname: string): string | null {
  if (caller.kind !== "page" || !caller.load) return null;
  const root = pageRoot(caller.page);
  return pathname === root || pathname.startsWith(`${root}/`)
    ? null
    : `This request carries the load of ${caller.page}, which works only under ${root}/.`;
}

/** What a sandboxed Page may read across its opaque origin: never with credentials. */
export const pageCors: Readonly<Record<string, string>> = {
  "access-control-allow-origin": OPAQUE_ORIGIN,
  "access-control-expose-headers": "*",
  vary: "origin",
};

/**
 * A sandboxed Page's preflight (ADR 0062). It grants nothing: the request itself is admitted
 * afterwards, and only as the Page or anonymous. No credentials are allowed, so the wildcards hold.
 */
export const pagePreflight: Readonly<Record<string, string>> = {
  ...pageCors,
  "access-control-allow-methods": "*",
  "access-control-allow-headers": "*",
  "access-control-max-age": "600",
};
