import { HOST_CONTEXT_HEADER, HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { hostContextTokenPath } from "@pe/host-contracts/node/service-identity";
import {
  findCredential,
  readCredential,
  releaseCredential,
  reveal,
  type Secret,
} from "@pe/host-contracts/credential-read";
import {
  parseContributionKey,
  type Basis,
  type Caller,
  type DocumentExecutionTarget,
  type DocumentKey,
  type ExecutionTarget,
} from "@pe/host-contracts/agent";
import { Refused } from "@pe/host-core";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const hostCredentials = new Map<Secret, { readonly slot: string; cleanup?: () => void }>();

function mintHostCredential(slot: string): Secret {
  const token = readCredential(slot, () => randomBytes(32).toString("base64url"));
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
    releaseCredential(credential.slot, token);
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

export const PAGE_LOAD_HEADER = "x-pe-page-load";
export const PAGE_LOAD_QUERY = "pe-page-load";

const PAGE_LOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;

export type PageLoad = {
  readonly id: string;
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

export type PanePress = {
  initiator: Extract<Caller, { kind: "pea" }>;
  actionId: string;
  target: DocumentExecutionTarget;
  script: string;
  sourceRevision: string;
};

const pageLoads = new Map<Secret, PageLoad>();
const contexts = new Map<Secret, Caller>();
const pageDoors = new WeakMap<
  Caller,
  { door: string; catalogSession?: string; panePress?: PanePress }
>();

/** Mint an opaque host caller context token (CLI terminal or Page door). */
export function mintContext(caller: Caller): Secret {
  const token = mintHostCredential("context");
  contexts.set(token, caller);
  return token;
}

export function retireContext(token: Secret): void {
  contexts.delete(token);
  retireHostCredential(token);
}

/** Resolve a host-minted caller context token presented on `x-pe-context`. */
export function contextCallerOf(rawHeader: string | undefined): Caller | undefined {
  const token = findCredential(rawHeader);
  return token ? contexts.get(token) : undefined;
}

/** Write the local CLI terminal context token beside the host's service receipt. */
export function writeTerminalContext(rootPath: string, serviceName: string) {
  // The host never calls itself under a context it inherited from the shell that started it.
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
    id: randomUUID(),
    page,
    target,
    view,
    readOnly,
    issuedAt: now,
    lifetimeMs: PAGE_LOAD_LIFETIME_MS,
  });
  expireHostCredential(token, PAGE_LOAD_LIFETIME_MS, () => pageLoads.delete(token));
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

const pageActDoor = (page: string) => `${pageRoot(page)}/act`;

const pageCatalogSession = (caller: Caller) => pageDoors.get(caller)?.catalogSession;
const pagePressOf = (caller: Caller) => pageDoors.get(caller)?.panePress;

export function mintPageDoor(
  page: string,
  door: string,
  catalogSession?: string,
  panePress?: PanePress,
  initiator?: PanePress["initiator"],
) {
  const effectiveInitiator = panePress?.initiator ?? initiator;
  const caller: Caller = {
    kind: "page",
    page,
    ...(effectiveInitiator && { initiator: effectiveInitiator }),
  };
  const token = mintHostCredential("page-request");
  contexts.set(token, caller);
  pageDoors.set(caller, { door, catalogSession, panePress });
  return {
    token,
    caller,
    retire: () => {
      pageDoors.delete(caller);
      retireContext(token);
    },
  };
}

/** An MCP client a person paired in Sharing settings: it carries the device it was paired as. */
export const pairedDevice = (caller: Caller) => caller.kind === "external-mcp" && !!caller.device;

/** Crossing admission for a caller targeting `destination` at `door`. */
export function admitCrossing(
  caller: Caller,
  destination: ExecutionTarget,
  door: string,
  scriptReads = false,
): Basis | null {
  if (caller.kind === "anonymous")
    throw new Refused({
      problem: "context.missing",
      status: 401,
      message: `Refused at ${door}: no caller context. Anonymous loopback calls are read-only; run this from Pea, the web app, or a Page.`,
    });
  if (caller.kind === "page" && !pageDoors.has(caller))
    throw new Refused({
      problem: "page.use-page-door",
      status: 403,
      message: `Pages act through ${pageActDoor(caller.page)}, not ${door}.`,
    });
  if (caller.kind === "human") return { kind: "human" };
  if (caller.kind === "service" || (caller.kind === "external-mcp" && !pairedDevice(caller)))
    throw new Refused({
      problem: "grant.context-cannot-hold",
      status: 403,
      message: `Refused at ${door}: ${caller.kind === "service" ? "service callers have no product write authority" : "an MCP client writes only once a person pairs it in Sharing settings"}.`,
    });
  if (
    destination.kind === "host" ||
    destination.kind === "sdk-session" ||
    (scriptReads && destination.kind === "document")
  )
    return null;
  return null;
}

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
  if (pageLoadOf(findCredential(headers[PAGE_LOAD_HEADER]))) return true;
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

/**
 * Resolves a caller from host-minted credentials (`x-pe-context` or sandboxed `x-pe-page-load`).
 * Never trusts self-asserted client headers; returns `{ refusal }` on invalid/retired/browser tokens.
 */
export function callerOf(
  headers: Readonly<Record<string, string | undefined>>,
):
  | { readonly caller: Caller }
  | { readonly refusal: { readonly code: "context.unknown"; readonly detail: string } } {
  const origin = headers.origin;
  const browser = origin !== undefined || headers["sec-fetch-site"] !== undefined;
  const contextHeader = headers[HOST_CONTEXT_HEADER];
  if (contextHeader !== undefined) {
    if (browser) {
      return {
        refusal: {
          code: "context.unknown",
          detail: "A browser request cannot present a caller context.",
        },
      };
    }
    const caller = contextCallerOf(contextHeader);
    if (!caller) {
      return {
        refusal: {
          code: "context.unknown",
          detail: "Caller context is unknown or retired.",
        },
      };
    }
    return { caller };
  }
  if (origin === OPAQUE_ORIGIN) {
    const loadHeader = headers[PAGE_LOAD_HEADER];
    if (loadHeader !== undefined) {
      const load = pageLoadOf(findCredential(loadHeader));
      if (!load) {
        return {
          refusal: {
            code: "context.unknown",
            detail: "Page load token is unknown or expired.",
          },
        };
      }
      return {
        caller: {
          kind: "page",
          page: load.page,
          load: {
            id: load.id,
            document: load.target,
            expiresAt: load.issuedAt + load.lifetimeMs,
            ...(load.view ? { view: load.view } : {}),
          },
        },
      };
    }
  }
  return { caller: { kind: "anonymous" } };
}
