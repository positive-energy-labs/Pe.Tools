import type {
  Basis,
  Caller,
  DocumentActTarget,
  DocumentExecutionTarget,
  DocumentKey,
  ExecutionTarget,
  Footprint,
  Origin,
  Refusal,
  RefusalCode,
} from "@pe/host-contracts/agent";
import { parseContributionKey, shellTimelineActor } from "@pe/host-contracts/agent";
import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  HOST_RUNTIME_SERVICE_HEADER,
} from "@pe/host-contracts/contracts";
import {
  findCredential,
  readCredential,
  releaseCredential,
  reveal,
  type Secret,
} from "@pe/host-contracts/credential-read";
import { hostContextTokenPath } from "@pe/host-contracts/node/service-identity";
import type { PersonRole } from "@pe/host-core/ports";
import { Refused } from "@pe/host-internal/refused";
import { invocationContext, type RequestPrincipal } from "@pe/runtime/context";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { hostOwnership } from "./host-ownership.ts";
import type { RunRegistry } from "./run-registry.ts";

/**
 * The control spine (ADR 0017): who is calling, whether a crossing into Revit is admitted, and
 * whether the reason it was admitted still holds when a step begins. Contexts live in memory only.
 * A host restart retires its T3 sidecar and every token it minted.
 */

/** A door's 403 names its refusal code here; request admission counts it (request-identity.ts). */
export const REFUSAL_HEADER = "x-pe-refusal";
export const refusalHeaders = (code: RefusalCode) => ({ [REFUSAL_HEADER]: code });
const refuse = (
  code: RefusalCode,
  door: string,
  reason: string,
  extra: Omit<Refusal, "code" | "door" | "reason"> = {},
) => new Refused({ code, door, reason, ...extra });

/* ── Contexts ─────────────────────────────────────────────────────────────────────────── */

type MintSpec =
  | { kind: "external-mcp"; label: string; device?: string }
  | { kind: "human"; via: "cli" };
const hostCredentials = new WeakMap<Secret, { slot: string; cleanup?: () => void }>();
const mintHostCredential = (owner: string, read = () => randomBytes(24).toString("base64url")) => {
  const slot = `${owner}:${randomUUID()}`;
  const token = readCredential(slot, read);
  hostCredentials.set(token, { slot });
  return token;
};
const retireHostCredential = (token: Secret) => {
  const credential = hostCredentials.get(token);
  if (!credential) return;
  hostCredentials.delete(token);
  try {
    credential.cleanup?.();
  } finally {
    releaseCredential(credential.slot, token);
  }
};
const expireHostCredential = (token: Secret, delay: number, cleanup: () => void) => {
  const credential = hostCredentials.get(token);
  if (!credential) return;
  const timer = setTimeout(() => retireHostCredential(token), delay).unref();
  credential.cleanup = () => {
    clearTimeout(timer);
    cleanup();
  };
};
const contexts = new Map<Secret, Caller>();
const BROWSER_CONTEXT_COOKIE = `pe-browser-${hostOwnership.serviceName}`;
const browserContexts = new Map<string, Extract<Caller, { kind: "human" }>>();
const browserSigningKey = randomBytes(32);
const browserLifetimeMs = 24 * 60 * 60_000;
const transportKey = (principal: RequestPrincipal) => JSON.stringify(principal);
const browserCookiePair = (headers: Readonly<Record<string, string | undefined>>) =>
  headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${BROWSER_CONTEXT_COOKIE}=`));

const signBrowserCookie = (principal: RequestPrincipal, claim: string) =>
  createHmac("sha256", browserSigningKey)
    .update(JSON.stringify([transportKey(principal), claim]))
    .digest("base64url");

const browserCookie = (
  principal: RequestPrincipal,
  headers: Readonly<Record<string, string | undefined>>,
) => {
  const value = browserCookiePair(headers)?.slice(BROWSER_CONTEXT_COOKIE.length + 1);
  const match = value?.match(/^(\d{13}\.[A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/);
  if (!value || !match) return;
  const [, claim, signature] = match;
  if (!claim || !signature) return;
  const expires = Number(claim.split(".")[0]);
  if (
    expires <= Date.now() ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(signBrowserCookie(principal, claim)))
  )
    return;
  return { value, expires };
};

/** Issue a signed cookie without keeping a context for a browser that never presents it. */
export function mintBrowserContext(
  principal: RequestPrincipal,
  headers: Readonly<Record<string, string | undefined>> = {},
): string {
  const claim = `${Date.now() + browserLifetimeMs}.${randomBytes(24).toString("base64url")}`;
  const value =
    browserCookie(principal, headers)?.value ?? `${claim}.${signBrowserCookie(principal, claim)}`;
  return `${BROWSER_CONTEXT_COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/${principal.kind === "local" ? "" : "; Secure"}`;
}

function browserCaller(
  principal: RequestPrincipal,
  headers: Readonly<Record<string, string | undefined>>,
) {
  const cookie = browserCookie(principal, headers);
  if (!cookie) return;
  const existing = browserContexts.get(cookie.value);
  if (existing) return existing;
  const caller: Extract<Caller, { kind: "human" }> =
    principal.kind === "local"
      ? { kind: "human", via: "local" }
      : { kind: "human", via: "tailnet", login: principal.login };
  const token = mintHostCredential("browser-session", () => cookie.value);
  browserContexts.set(cookie.value, caller);
  expireHostCredential(token, cookie.expires - Date.now(), () =>
    browserContexts.delete(cookie.value),
  );
  return caller;
}

/** A secret bearer token for one caller. The receipt names `context` (an id), never the token. */
export function mintContext(spec: MintSpec): Secret {
  const token = mintHostCredential("caller-context");
  const bound = structuredClone(spec);
  contexts.set(
    token,
    Object.freeze(bound.kind === "human" ? bound : { ...bound, context: randomUUID() }),
  );
  return token;
}
export const retireContext = (token: Secret) => {
  contexts.delete(token);
  retireHostCredential(token);
};

/**
 * The Pea caller of one T3 turn, built per request. Pe mints no token for it: T3's per-thread MCP
 * bearer is the credential and T3 owns its lifetime (SEAMS P3). `run` is `thread:turn` of the live
 * turn; `root` is the subagent root's run, whose Stop stops this one.
 */
function mintT3RunContext(spec: {
  kind: "pea";
  run: { thread: string; turn: string };
  root: { thread: string; turn: string };
}): Extract<Caller, { kind: "pea" }> {
  const run = Object.freeze({ thread: spec.run.thread, turn: spec.run.turn });
  const root = Object.freeze({ thread: spec.root.thread, turn: spec.root.turn });
  return Object.freeze({
    kind: "pea",
    context: `t3:${run.thread}:${run.turn}`,
    thread: run.thread,
    run,
    root,
  });
}

export interface T3RunRef {
  readonly thread: string;
  readonly turn: string;
}
/** What a T3 per-thread MCP bearer names right now (`T3PluginHost.resolveMcpSession`). */
export interface T3McpSession {
  readonly thread: string;
  /** The thread's live turn (or bearer's pinned turn); null between turns. */
  readonly turn: string | null;
  readonly stopRequested: boolean;
  /** Live turns of the subagent ancestors, nearest first; the last is the root run. */
  readonly ancestors: ReadonlyArray<T3RunRef>;
  /** Who initiated this turn. Only `owner` retains Pea write authority; `client` stays read-only; `guest` is refused. */
  readonly initiatingRole: PersonRole;
}
export type T3RunLifecycleEvent =
  | ({ readonly type: "stop-requested" } & T3RunRef)
  | ({ readonly type: "ended"; readonly reason: "completed" | "failed" | "stopped" } & T3RunRef);

/** What Pe asks T3 about a bearer and its turns: the `T3PluginHost` seam, nothing else of T3's. */
export interface T3RunSource {
  readonly resolveMcpSession: (bearer: string) => Promise<T3McpSession | undefined>;
  readonly onRunLifecycle: (cb: (event: T3RunLifecycleEvent) => void) => void;
}

const PEA_HOP_FALLBACK_TTL_MS = 60 * 60 * 1000;

/**
 * T3 owns which turn is live and when it ends; the run registry owns what Pe admits under it. A
 * Stop or turn end closes the run synchronously, before any later write's admission or step
 * checkpoint can read it (ADR 0038: a racing write is refused, never half-applied).
 */
export function bindT3Runs(source: T3RunSource) {
  source.onRunLifecycle((event) => {
    const runs = sources.runs;
    if (!runs) return;
    const ref = { thread: event.thread, turn: event.turn };
    if (event.type === "stop-requested" || event.reason === "stopped") runs.stop(ref);
    if (event.type === "ended") runs.close(ref, event.reason);
  });
  return async (
    bearer: string,
  ): Promise<
    | {
        readonly caller: Caller;
        readonly hopContext: string;
        readonly retireHop: () => void;
      }
    | "guest"
    | undefined
  > => {
    const session = await source.resolveMcpSession(bearer);
    if (!session) return undefined;
    if (session.initiatingRole === "guest") return "guest";
    let caller: Caller;
    if (session.initiatingRole !== "owner") {
      // Paired read-only client turns (and any unrecorded role, fail-closed) never gain Pea writes.
      caller = Object.freeze({
        kind: "external-mcp",
        context: session.turn
          ? `t3:client:${session.thread}:${session.turn}`
          : `t3:client:${session.thread}`,
        label: "t3-client",
      });
    } else if (!session.turn) {
      // Between turns Pea reads; a write has no run to stand on and is refused as `run.none`.
      caller = Object.freeze({
        kind: "pea",
        context: `t3:${session.thread}`,
        thread: session.thread,
      });
    } else {
      const run = { thread: session.thread, turn: session.turn };
      const root = session.ancestors.at(-1) ?? run;
      sources.runs?.register(run, session.ancestors);
      if (session.stopRequested) sources.runs?.stop(run);
      caller = mintT3RunContext({ kind: "pea", run, root });
    }
    // Pin this hop's exact (thread, turn, role) on a per-hop context token so nested HTTP calls
    // never re-read T3's live active turn or drift to a newer turn while this hop is in flight.
    const token = mintHostCredential("pea-hop");
    contexts.set(token, caller);
    expireHostCredential(token, PEA_HOP_FALLBACK_TTL_MS, () => contexts.delete(token));
    return {
      caller,
      hopContext: reveal(token),
      retireHop: () => retireContext(token),
    };
  };
}

/** Origin comes only from authenticated transport, never a caller-supplied body. */
export const originOf = (caller: Caller): Origin => {
  // The engine's call id names a call, not a run: run identity and admission never see it.
  const actor = caller.kind === "page" ? (caller.initiator ?? caller) : caller;
  const run = actor.kind === "pea" && actor.run ? runRefOf(actor.run) : null;
  return { caller: actor, run, root: actor.kind === "pea" ? (actor.root ?? run) : null };
};
const runRefOf = ({
  engineCallId: _,
  ...run
}: NonNullable<Extract<Caller, { kind: "pea" }>["run"]>) => run;

/**
 * BUILD-RULES ruling 1: the owner's own terminal is a human. The host writes one `human/cli`
 * token beside its service receipt. Operator terminals read it. T3 shells use the run exchange.
 * The token file's access follows the Windows account. The context marks cooperating callers.
 */
export function writeTerminalContext(serviceName: string) {
  // The host never calls itself under a context it inherited from the shell that started it.
  delete process.env[HOST_CONTEXT_VARIABLE];
  const token = mintContext({ kind: "human", via: "cli" });
  const path = hostContextTokenPath(hostOwnership.rootPath, serviceName);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, reveal(token), { mode: 0o600 });
  return {
    retire() {
      try {
        // A competing host may have written the path since (acceptance R4d): remove only our own.
        if (existsSync(path) && readFileSync(path, "utf8") === reveal(token)) rmSync(path);
      } finally {
        retireContext(token);
      }
    },
  };
}

/** What a sandboxed document's requests carry as `Origin`: a Page's, since every Page is sandboxed. */
export const OPAQUE_ORIGIN = "null";

/*
 * A Page load (ADR 0062 rule 7). Chromium sends no Referer and no cookie from a sandboxed document's
 * own requests (real-browser probe, 2026-11-30), so a Page cannot be named by either. The host mints
 * one record per served Page document and writes its token into that document alone; every request
 * the Page then makes carries it (`PAGE_LOAD_HEADER`, or `PAGE_LOAD_QUERY` on an event stream). The
 * record also carries the identity of the native view when Revit made the document request.
 */
export type PageLoad = {
  readonly id: string;
  readonly page: string;
  readonly target: DocumentKey | null;
  readonly view: {
    readonly id: string;
    readonly surface: "revit-strip" | "revit-pane";
    readonly session: string;
  } | null;
  readonly issuedAt: number;
  readonly lifetimeMs: number;
};
export const PAGE_LOAD_HEADER = "x-pe-page-load";
export const PAGE_LOAD_QUERY = "pe-page-load";
// ponytail: one day per load, in memory; a host restart ends every load, so an open Page must reload.
const PAGE_LOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;
const pageLoads = new Map<Secret, PageLoad>();
/** Mint the load of one served Page document; its token goes into that document only. */
export function mintPageLoad(
  page: string,
  target: DocumentKey | null,
  now = Date.now(),
  view: PageLoad["view"] = null,
) {
  const token = mintHostCredential("page-load");
  pageLoads.set(token, {
    id: randomUUID(),
    page,
    target,
    view,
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
export const pageRoot = (page: string) => {
  const ref = parseContributionKey(page);
  if (ref?.kind !== "page") throw Error(`'${page}' is not a Page key`);
  return ref.packageId === "pages"
    ? `/pages/${ref.path}`
    : `/pages/${ref.packageId}--${ref.path.slice("pages/".length)}`;
};
const pageActDoor = (page: string) => `${pageRoot(page)}/act`;

/**
 * Mint the caller from the transport. A token wins and must be one this host minted; a browser
 * may never present one. A browser needs a host-minted, transport-bound HttpOnly cookie.
 * A request from an opaque origin is a Page or no one, never the person (ADR 0062): every Page
 * document is served sandboxed, and its requests name their Page by the load the host minted.
 */
export function callerOf(
  principal: RequestPrincipal,
  headers: Readonly<Record<string, string | undefined>>,
): { caller: Caller } | { refusal: { code: RefusalCode; detail: string } } {
  const presented = headers[HOST_CONTEXT_HEADER];
  const token = findCredential(presented);
  const browser = headers.origin !== undefined || headers["sec-fetch-site"] !== undefined;
  if (presented !== undefined) {
    if (browser)
      return {
        refusal: {
          code: "context.unknown",
          detail: "A browser request cannot present a caller context.",
        },
      };
    const caller = token && contexts.get(token);
    return caller
      ? { caller }
      : {
          refusal: {
            code: "context.unknown",
            detail: "This host never minted that caller context, or it ended with a restart.",
          },
        };
  }
  const anonymous = { caller: { kind: "anonymous" } } as const;
  if (headers.origin === OPAQUE_ORIGIN) {
    const load = pageLoadOf(findCredential(headers[PAGE_LOAD_HEADER]));
    return load
      ? {
          caller: {
            kind: "page",
            page: load.page,
            load: {
              ...(load.view?.surface === "revit-pane" && { id: load.id }),
              document: load.target,
              expiresAt: load.issuedAt + load.lifetimeMs,
              ...(load.view && { view: load.view }),
            },
          },
        }
      : anonymous;
  }
  if (!browser || headers[HOST_RUNTIME_SERVICE_HEADER] === undefined || !headers.referer)
    return anonymous;
  const minted = browserCaller(principal, headers);
  return minted ? { caller: minted } : anonymous;
}

/** Replay only this host's validated browser credential and its identity markers on a nested hop. */
export function browserContextHeaders(
  principal: RequestPrincipal,
  headers: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  if (headers.origin === undefined && headers["sec-fetch-site"] === undefined) return {};
  const admitted = callerOf(principal, headers);
  if ("refusal" in admitted) return {};
  const selected: Record<string, string> = {};
  for (const key of ["origin", "referer", "sec-fetch-site"])
    if (headers[key] !== undefined) selected[key] = headers[key];
  // A Page carries no browser credential; its identity is its load, on its own Page's paths only.
  const cookie = admitted.caller.kind === "human" ? browserCookiePair(headers) : undefined;
  if (cookie) selected.cookie = cookie;
  return selected;
}

export type RoutePermission =
  | import("@pe/host-contracts/pe-api").PeRoutePermission
  | "service"
  | "mcp";

/** Transport admission consumes the declared permission, independently of document rw admission. */
export function admitRequest(caller: Caller, permission: RoutePermission, door: string): void {
  if (
    ![
      "read",
      "caller",
      "operation",
      "human",
      "admin",
      "grant",
      "human-or-pea",
      "service",
      "mcp",
    ].includes(permission)
  )
    throw refuse(
      "permission.undeclared",
      door,
      `Refused at ${door}: this route declares no permission.`,
    );
  if (permission === "read" || permission === "mcp") return;
  // The add-in's context-free callbacks reach /call; its door admits them by key (`admitAnonymousCall`).
  if (permission === "operation" && caller.kind === "anonymous") return;
  if (caller.kind === "anonymous")
    throw refuse("context.missing", door, `Refused at ${door}: anonymous callers are read-only.`);
  if (permission === "human" || permission === "admin") {
    requireHuman(caller, door, "this route");
    return;
  }
  if (permission === "service" && caller.kind === "service") return;
  if (caller.kind === "service" || permission === "service")
    throw refuse(
      "human.only",
      door,
      `Refused at ${door}: the service caller is limited to shutdown and window.`,
    );
  if (caller.kind === "external-mcp" && permission !== "operation")
    throw refuse(
      "grant.context-cannot-hold",
      door,
      `Refused at ${door}: an external MCP device reaches documents through operation routes only.`,
    );
  if (
    (permission === "grant" || permission === "human-or-pea") &&
    caller.kind !== "human" &&
    caller.kind !== "pea"
  )
    throw refuse(
      "human.only",
      door,
      `Refused at ${door}: only a human or Pea may select a binding.`,
    );
}

/** What Pe.App's `TsHostCallClient` asks with no context: host-local Pod reads for native scripts. */
const ANONYMOUS_CALL_KEYS = new Set(["pod.list", "pod.capture"]);

/** At /call an anonymous caller runs only the add-in's two Pod reads; every other key refuses. */
export function admitAnonymousCall(caller: Caller, key: string): void {
  if (caller.kind === "anonymous" && !ANONYMOUS_CALL_KEYS.has(key))
    throw refuse(
      "context.missing",
      "/call",
      `Refused at /call: an anonymous caller may only read Pods, not '${key}'.`,
    );
}

/** Only authenticated human and Pea invocations author shared Work. */
export const workActorOf = (caller: Caller) => {
  const actor = shellTimelineActor(caller);
  if (actor.kind === "human" || actor.kind === "pea") return actor;
  throw refuse(
    caller.kind === "page" ? "page.use-page-door" : "context.missing",
    "/pe/route-state",
    "Shared Work edits require a human or Pea invocation; trust-adapter callers cannot author as Pea",
  );
};
export const workAuthorOf = (caller: Caller): "human" | "pea" => workActorOf(caller).kind;

/**
 * The caller of the current invocation context: the one the identity middleware minted for a
 * request, or a recovered row's stored caller that the journal sets around its re-entry
 * (`ActionJournal.recover`); anonymous outside both. A door reads
 * it once, before its first suspension, and passes it down: an Effect fiber resumed by a socket or
 * bridge callback runs outside the request's AsyncLocalStorage (`caller-carriage.test.ts`).
 */
export const currentCaller = (): Caller => invocationContext()?.caller ?? { kind: "anonymous" };

/** A human-only door: anonymous is `context.missing`, any other caller `human.only`. */
export function requireHuman(caller: Caller, door: string, what: string) {
  if (caller.kind === "human") return caller;
  throw caller.kind === "anonymous"
    ? refuse(
        "context.missing",
        door,
        `Refused at ${door}: no caller context; ${what} is a human act.`,
      )
    : refuse(
        "human.only",
        door,
        `Refused at ${door}: ${what} is human-only; ${caller.kind} calls are refused.`,
      );
}

/* ── Sources: the head store and what Pea's acquisitions hold ─────────────────────────── */

type Sources = {
  runs?: RunRegistry["Service"];
  /** The acquisition that holds this exact lifetime; null (fail closed) when none is proven. */
  acquired: (lifetime: DocumentActTarget) => string | null;
  /** The held acquisition that started the Revit behind this bridge session. */
  acquiredSession: (session: string) => string | null;
};
const sources: Sources = {
  acquired: () => null,
  acquiredSession: () => null,
};
/** Bound at boot: acquisition evidence and the run registry. */
export const bindControl = (bound: Partial<Sources>) => void Object.assign(sources, bound);
export const subscribeRunChanges = (listener: () => void) =>
  sources.runs?.subscribe(listener) ?? (() => {});
export const assertRunAdmission = (origin: Origin, door = "/actions") => {
  if (origin.caller.kind !== "pea") return;
  if (!sources.runs) throw refuse("run.none", door, "No Pea run owns this write.");
  if (!origin.run || !origin.root)
    throw refuse(
      "run.none",
      door,
      "This Pea process is not inside a running turn, so it has no run. Send the command from a tool call or shell of the current turn.",
    );
  try {
    sources.runs.assertOpen(origin);
  } catch (error) {
    throw refuse("run.closed", door, String(error));
  }
};
/** Page/device trust is a separate adapter; a bound document never grants host-resource writes. */
export const validateFootprintCaller = (
  caller: Caller,
  footprint: Footprint,
  target: ExecutionTarget,
) => {
  if (caller.kind === "human" || caller.kind === "pea") return;
  for (const effect of footprint) {
    if (effect.kind !== "document")
      throw refuse(
        caller.kind === "page" ? "page.use-page-door" : "grant.context-cannot-hold",
        "/actions",
        `${caller.kind} has no member, file, publication or session effect capability`,
      );
    if (target.kind !== "document" || !("fence" in target) || target.key !== effect.key)
      throw refuse(
        "grant.required",
        "/actions",
        `The effect on ${effect.key} needs its own admitted document fence.`,
      );
    admitCrossing(caller, target, "/actions");
  }
};
/** A Pea command already admitted stops when its run is stopped, fails or the host restarts. */
export const commandCheckpoint = (origin: Origin) => {
  if (origin.caller.kind === "pea") {
    if (!sources.runs) throw Error("run.closed: no active host run registry");
    sources.runs.checkpoint(origin);
  }
};

function acquisitionBasis(
  destination: Extract<ExecutionTarget, { kind: "session" | "document" }>,
): Basis | null {
  if (destination.kind === "document") {
    // An acquisition holds one exact lifetime; a bare key proves none.
    const lifetime = exact(destination);
    const id = lifetime && sources.acquired(lifetime);
    return id ? { kind: "acquisition", id, scope: { kind: "document", lifetime } } : null;
  }
  const id = sources.acquiredSession(destination.session);
  return id
    ? { kind: "acquisition", id, scope: { kind: "process", session: destination.session } }
    : null;
}
/** A document as a caller names it: the key, with the fence when it names one exact open lifetime. */
type Named = Pick<DocumentActTarget, "key"> | DocumentActTarget;
const exact = (named: Named): DocumentActTarget | null =>
  "fence" in named && named.fence ? { key: named.key, fence: named.fence } : null;
const refText = (ref: Named) => ref.key;

/**
 * A script run's footprint, admitted: its target alone. Departs from ADR 0017 rule 7 (K9, authority
 * over every open document): native code now fences a run to its target, rolling back whatever it
 * commits in any other document that was open when it started (`RevitScriptExecutionService`
 * `SiblingFence`, fresh Revit 2025, 2026-11-14), so a sibling needs no authority. The boundary that
 * still holds: the target needs write authority unless the run is a ReadOnly read on a named
 * target, which has no footprint.
 */
export function admitScript(
  caller: Caller,
  target: Named,
  door: string,
  readOnly: boolean,
): Footprint {
  if (readOnly && readConsent(caller, target)) return [];
  if (caller.kind !== "human") admitCrossing(caller, { kind: "document", ...target }, door);
  const lifetime = exact(target);
  if (!lifetime)
    throw refuse("grant.required", door, "A script write requires an exact document fence.");
  return [{ kind: "document", key: lifetime.key }];
}

/* ── The crossing ─────────────────────────────────────────────────────────────────────── */

/**
 * A script whose requested mode is ReadOnly (the contract default). Revit rolls back its changes to
 * the target document, so the target needs no write authority, and the native sibling fence rolls
 * back a commit on any other open document (`admitScript`). It is a read for a human, and for Pea
 * or a Page that names its target (ADR 0062).
 * External MCP keeps it a write. NoTransaction and WriteTransaction are always writes.
 */
export const readsOnly = (key: string, input: unknown): boolean => {
  if (key !== "scripting.execute") return false;
  const run = (input ?? {}) as { permissionMode?: unknown; sourcePath?: unknown };
  // A Pod entrypoint run that names no mode takes the mode pod.json declares (native
  // `PodManifest.ModeFor`), which may write, so it is a read only when it says ReadOnly. The Page
  // door and Pea door always name the mode (`declaredScriptRun`). Inline source defaults to ReadOnly.
  return run.sourcePath == null
    ? (run.permissionMode ?? "ReadOnly") === "ReadOnly"
    : run.permissionMode === "ReadOnly";
};

/** Who may run a ReadOnly script on `target` without write authority. A Page reads as Pea does (ADR 0062). */
/** An MCP client a person paired in Sharing settings: it carries the device it was paired as. */
export const pairedDevice = (caller: Caller) => caller.kind === "external-mcp" && !!caller.device;
const readConsent = (caller: Caller, target?: Named): boolean =>
  caller.kind === "human" ||
  ((caller.kind === "pea" || caller.kind === "page" || pairedDevice(caller)) && !!target);
export const consentedRead = (
  caller: Caller,
  key: string,
  input: unknown,
  target?: Named,
): boolean =>
  // TODO(readonly-script-isolation): docs/features/routes/LEDGER.md#s7-d090a2a7d4 User ruling 2026-10-29: Pea ReadOnly scripts must run without
  // approval. Sibling documents are fenced natively (`admitScript`); revisit filesystem isolation later; do not restore blanket approval.
  readsOnly(key, input) && readConsent(caller, target);

/**
 * Admit one crossing at `door`, or throw `Refused`. Null means the crossing needs no basis: a
 * consented read, a host leaf, or a lifecycle selection whose census belongs to the Instances
 * action.
 */
export function admitCrossing(
  caller: Caller,
  destination: ExecutionTarget,
  door: string,
  scriptReads = false,
): Basis | null {
  if (caller.kind === "anonymous")
    throw refuse(
      "context.missing",
      door,
      `Refused at ${door}: no caller context. Anonymous loopback calls are read-only; run this from Pea, the web app, or a Page.`,
    );
  // A Page is admitted as Pea is (ADR 0062), once its door minted it; the door's path names it on
  // the receipt. A Page's own browser request at `/actions` has no door and is refused.
  if (caller.kind === "page" && !pageDoors.has(caller))
    throw refuse(
      "page.use-page-door",
      door,
      `Pages act through ${pageActDoor(caller.page)}, not ${door}.`,
    );
  if (caller.kind === "human") return { kind: "human" };
  // A paired device names its target per call and is admitted as Pea is (ADR 0062, owner ruling 4).
  // An MCP client a person never paired reads only.
  if (caller.kind === "service" || (caller.kind === "external-mcp" && !pairedDevice(caller)))
    throw refuse(
      "grant.context-cannot-hold",
      door,
      `Refused at ${door}: ${caller.kind === "service" ? "service callers have no product write authority" : "an MCP client writes only once a person pairs it in Sharing settings"}.`,
    );
  if (
    destination.kind === "host" ||
    destination.kind === "sdk-session" ||
    (scriptReads && destination.kind === "document")
  )
    return null;
  const acquired = acquisitionBasis(destination);
  if (acquired) return acquired;
  // Guarded acts return "held" at their own doors (ADR 0038, guards.ts).
  return null;
}

/**
 * The page doors cross through the host's own `/actions` and `/call` under one context minted per
 * request. Only a caller minted here may cross; a page's own browser request to
 * `/actions` (a Referer-minted `page`) is `page.use-page-door`.
 */
export type PanePress = {
  initiator: Extract<Caller, { kind: "pea" }>;
  actionId: string;
  target: DocumentExecutionTarget;
  script: string;
  sourceRevision: string;
};
const pageDoors = new WeakMap<
  Caller,
  { door: string; catalogSession?: string; panePress?: PanePress }
>();

export const pageCatalogSession = (caller: Caller) => pageDoors.get(caller)?.catalogSession;
export const pagePressOf = (caller: Caller) => pageDoors.get(caller)?.panePress;

/** An action owns a distinct weak capability; retiring its request still revokes direct reads. */
export function retainActionCaller(caller: Caller): Caller {
  const door = caller.kind === "page" ? pageDoors.get(caller) : undefined;
  if (!door) return caller; // Unminted Page callers still fail the normal admission guard.
  const retained = Object.freeze({ ...caller });
  pageDoors.set(retained, door);
  return retained;
}

export function mintPageDoor(
  page: string,
  door: string,
  catalogSession?: string,
  panePress?: PanePress,
) {
  const caller: Caller = {
    kind: "page",
    page,
    ...(panePress && { initiator: panePress.initiator }),
  };
  const token = mintHostCredential("page-request");
  contexts.set(token, caller);
  pageDoors.set(caller, { door, catalogSession, panePress });
  return {
    token,
    retire: () => {
      // Only the command journal may retain a separate action capability; this request ends now.
      pageDoors.delete(caller);
      retireContext(token);
    },
  };
}

/**
 * A document acquisition holds while its exact lifetime still matches.
 */
export async function live(basis: Basis | null, door = "step begin"): Promise<Refused | null> {
  if (basis?.kind === "acquisition" && basis.scope.kind === "document")
    return sources.acquired(basis.scope.lifetime) === basis.id
      ? null
      : refuse(
          "acquisition.unproven",
          door,
          `Refused at ${door}: acquisition '${basis.id}' no longer holds ${refText(basis.scope.lifetime)} (closed, released, or no longer certified independent).`,
          { lifetime: basis.scope.lifetime },
        );
  // Retained receipts still carry retired bases: they are evidence, never authority to continue.
  if (basis?.kind !== "grant" && basis?.kind !== "full-access") return null;
  return refuse(
    "grant.revoked",
    door,
    "Thread grants and Full-access approvals are retired; submit a new explicit command under the current run.",
    { lifetime: basis.lifetime },
  );
}

/* ── Removal ──────────────────────────────────────────────────────────────────────────── */

export const callerThread = (caller: Caller) => (caller.kind === "pea" ? caller.thread : null);

/**
 * Only the window and its Pea turn can change shared Work through the Work door. A Pea write needs
 * its own open, unstopped run (ADR 0038): a stopped or ended turn never mutates Work (Stop bug 2).
 */
export function workCallerRefusal(caller: Caller, door: string): Response | undefined {
  if (caller.kind === "pea") return runRefusal(caller, door);
  if (caller.kind === "human") return;
  return Response.json(
    {
      ok: false,
      kind: "error",
      error:
        caller.kind === "page"
          ? `page.use-page-door: Pages act through /pages/<slug>/act, not /pe/route-state.`
          : caller.kind === "external-mcp"
            ? "External MCP devices act on documents, not on shared Work."
            : "context.missing: Refused at /pe/route-state: no caller context. Anonymous loopback calls are read-only; run this from Pea, the web app, or a Page.",
      refusal: {
        code:
          caller.kind === "page"
            ? "page.use-page-door"
            : caller.kind === "external-mcp"
              ? "grant.context-cannot-hold"
              : "context.missing",
        door: door,
        reason:
          caller.kind === "page"
            ? "Pages act through /pages/<slug>/act."
            : caller.kind === "external-mcp"
              ? "External MCP devices act on documents, not on shared Work."
              : "Anonymous loopback calls are read-only.",
      },
    },
    {
      status: 403,
      headers: refusalHeaders(caller.kind === "page" ? "page.use-page-door" : "context.missing"),
    },
  );
}

/** A Pea write door's run check as its 403: the same admission `/actions` applies. */
function runRefusal(caller: Caller, door: string): Response | undefined {
  try {
    assertRunAdmission(originOf(caller), door);
    return;
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return Response.json(
      { ok: false, kind: "error", error: error.message, refusal: error.refusal },
      { status: 403, headers: refusalHeaders(error.refusal.code) },
    );
  }
}
