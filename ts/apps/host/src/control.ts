import { lastReadAct } from "./read-fences.ts";
import { Refused } from "@pe/host-internal/refused";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { hostContextTokenPath } from "@pe/host-contracts/service-identity";
import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  HOST_RUNTIME_SERVICE_HEADER,
} from "@pe/host-contracts/contracts";
import { invocationContext, type RequestPrincipal } from "@pe/runtime/context";
import type { T3ContextRequest } from "@pe/mcps/server";
import { Effect, Schema } from "effect";
import type { RunRegistry } from "./run-registry.ts";
import { hostOwnership } from "./host-ownership.ts";
import {
  pageKeyOf,
  parseContributionKey,
  sameOpenFence,
  shellTimelineActor,
} from "@pe/agent-contracts";
import type {
  Basis,
  Caller,
  DocumentActTarget,
  DocumentKey,
  OpenFence,
  ExecutionTarget,
  PageChoice,
  Refusal,
  RefusalCode,
  ThreadHead,
  Origin,
  Footprint,
  RunRef,
} from "@pe/agent-contracts";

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
  | { kind: "pea"; thread: string; run?: RunRef; root?: RunRef }
  | { kind: "external-mcp"; label: string; device?: string }
  | { kind: "human"; via: "cli" };
const contexts = new Map<string, Caller>();
const t3Runs = new Map<string, RunRegistry["Service"]>();
const BROWSER_CONTEXT_COOKIE = `pe-browser-${hostOwnership.serviceName}`;
const browserContexts = new Map<
  string,
  { caller: Extract<Caller, { kind: "human" }>; transport: string }
>();
const transportKey = (principal: RequestPrincipal) => JSON.stringify(principal);
const browserCookiePair = (headers: Readonly<Record<string, string | undefined>>) =>
  headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${BROWSER_CONTEXT_COOKIE}=`));

/** Mint on a verified SPA navigation; headers on a later API request cannot create a human. */
export function mintBrowserContext(
  principal: RequestPrincipal,
  headers: Readonly<Record<string, string | undefined>> = {},
): string {
  const existing = browserCookiePair(headers)?.slice(BROWSER_CONTEXT_COOKIE.length + 1);
  // Navigation in another tab must not change the owner of already-open Readings.
  const token =
    existing && browserContexts.get(existing)?.transport === transportKey(principal)
      ? existing
      : randomBytes(24).toString("base64url");
  browserContexts.set(token, {
    transport: transportKey(principal),
    caller:
      principal.kind === "local"
        ? { kind: "human", via: "local" }
        : {
            kind: "human",
            via: "tailnet",
            login: principal.login,
          },
  });
  return `${BROWSER_CONTEXT_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/${principal.kind === "local" ? "" : "; Secure"}`;
}

/** A secret bearer token for one caller. The receipt names `context` (an id), never the token. */
export function mintContext(spec: MintSpec): string {
  const token = randomBytes(24).toString("base64url");
  const bound = structuredClone(spec);
  if (bound.kind === "pea") {
    if (bound.run) Object.freeze(bound.run);
    if (bound.root) Object.freeze(bound.root);
  }
  contexts.set(
    token,
    Object.freeze(bound.kind === "human" ? bound : { ...bound, context: randomUUID() }),
  );
  return token;
}
export const retireContext = (token: string) => {
  contexts.delete(token);
  t3Runs.delete(token);
};

/** A context from the T3 exchange remains bound to its original registry and run. */
export function mintT3RunContext(
  spec: Extract<MintSpec, { kind: "pea" }>,
  runs: RunRegistry["Service"],
) {
  const token = mintContext(spec);
  t3Runs.set(token, runs);
  return token;
}

export class T3ContextRefused extends Schema.TaggedError<T3ContextRefused>()("T3ContextRefused", {
  code: Schema.Literals(["context.unknown", "run.none", "run.closed", "t3.disabled"]),
  detail: Schema.String,
}) {}

type T3ContextExchange = (
  secret: string,
  evidence: T3ContextRequest,
) => Effect.Effect<{ context: string }, T3ContextRefused>;
let t3Exchange: T3ContextExchange | undefined;
export const bindT3ContextExchange = (exchange: T3ContextExchange) => {
  t3Exchange = exchange;
  return () => {
    if (t3Exchange === exchange) t3Exchange = undefined;
  };
};
export const exchangeT3Context = (secret: string, evidence: T3ContextRequest) =>
  Effect.suspend(
    () =>
      t3Exchange?.(secret, evidence) ??
      Effect.fail(
        new T3ContextRefused({
          code: "t3.disabled",
          detail: "No T3 context exchange is attached.",
        }),
      ),
  );

/** Origin comes only from authenticated transport, never a caller-supplied body. */
export const originOf = (caller: Caller): Origin => ({
  caller,
  run: caller.kind === "pea" ? (caller.run ?? null) : null,
  root: caller.kind === "pea" ? (caller.root ?? caller.run ?? null) : null,
});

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
  writeFileSync(path, token, { mode: 0o600 });
  return {
    retire() {
      retireContext(token);
      // A competing host may have written the path since (acceptance R4d): remove only our own.
      if (existsSync(path) && readFileSync(path, "utf8") === token) rmSync(path);
    },
  };
}

/** The write door of a page key: the inverse of `pageKeyOf`. */
export const pageActDoor = (page: string) => {
  const ref = parseContributionKey(page);
  if (ref?.kind !== "page") throw Error(`'${page}' is not a Page key`);
  return ref.packageId === "pages"
    ? `/pages/${ref.path}/act`
    : `/pages/${ref.packageId}--${ref.path.slice("pages/".length)}/act`;
};

/**
 * Mint the caller from the transport. A token wins and must be one this host minted; a browser
 * may never present one. A browser needs a host-minted, transport-bound HttpOnly cookie.
 * Page Referers still act as Pages; a missing Referer is anonymous.
 */
export function callerOf(
  principal: RequestPrincipal,
  headers: Readonly<Record<string, string | undefined>>,
): { caller: Caller } | { refusal: { code: RefusalCode; detail: string } } {
  const token = headers[HOST_CONTEXT_HEADER];
  const browser = headers.origin !== undefined || headers["sec-fetch-site"] !== undefined;
  if (token !== undefined) {
    if (browser || (t3Runs.has(token) && principal.kind !== "local"))
      return {
        refusal: {
          code: "context.unknown",
          detail: browser
            ? "A browser request cannot present a caller context."
            : "T3 caller contexts require the local transport.",
        },
      };
    const caller = contexts.get(token);
    const runs = t3Runs.get(token);
    if (caller && runs && !runs.isOpen(originOf(caller)))
      return { refusal: { code: "run.closed", detail: "This T3 run has ended." } };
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
  if (!browser || headers[HOST_RUNTIME_SERVICE_HEADER] === undefined || !headers.referer)
    return anonymous;
  const path = URL.parse(headers.referer)?.pathname;
  if (!path) return anonymous;
  if (path === "/pages" || path.startsWith("/pages/")) {
    const slug = /^\/pages\/([^/]+)\//.exec(path)?.[1];
    const page = slug ? pageKeyOf(decodeURIComponent(slug)) : null;
    return page ? { caller: { kind: "page", page } } : anonymous;
  }
  const cookie = browserCookiePair(headers)?.slice(BROWSER_CONTEXT_COOKIE.length + 1);
  const minted = cookie ? browserContexts.get(cookie) : undefined;
  return minted?.transport === transportKey(principal) ? { caller: minted.caller } : anonymous;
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
  // A Page keeps its Referer identity, never the human's browser credential.
  const cookie = admitted.caller.kind === "human" ? browserCookiePair(headers) : undefined;
  if (cookie) selected.cookie = cookie;
  return selected;
}

export type RoutePermission =
  | import("@pe/host-contracts/pe-api").PeRoutePermission
  | "service"
  | "mcp";

/** Transport admission consumes the declared permission, independently of document rw admission. */
export function admitRequest(
  caller: Caller,
  permission: RoutePermission,
  door: string,
  remote?: { paired: boolean; allowAdministration: boolean },
): void {
  if (remote && !remote.paired)
    throw refuse(
      "device.unpaired",
      door,
      "Pair this device from Sharing settings on the host before using host control.",
    );
  if (remote && !remote.allowAdministration && (permission === "admin" || permission === "grant"))
    throw refuse(
      "identity.remote-administration",
      door,
      "Remote administration and remote rw consent are disabled on this host.",
    );
  if (
    ![
      "read",
      "caller",
      "operation",
      "human",
      "admin",
      "grant",
      "human-or-pea",
      "human-or-page",
      "service",
      "mcp",
      "pair",
    ].includes(permission)
  )
    throw refuse(
      "permission.undeclared",
      door,
      `Refused at ${door}: this route declares no permission.`,
    );
  if (permission === "read" || permission === "mcp" || permission === "pair") return;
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
      `Refused at ${door}: external MCP is read-only until human pairing exists.`,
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
  if (permission === "human-or-page" && caller.kind !== "page" && caller.kind !== "human")
    throw refuse(
      "page.binding-not-yours",
      door,
      `Refused at ${door}: only a Page or human may use this binding.`,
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
  heads: ((thread: string) => ThreadHead) | null;
  subscribeHeads?: (notify: () => void) => () => void;
  /** The acquisition that holds this exact lifetime; null (fail closed) when none is proven. */
  acquired: (lifetime: DocumentActTarget) => string | null;
  /** The held acquisition that started the Revit behind this bridge session. */
  acquiredSession: (session: string) => string | null;
  deviceThread?: (device: string) => string | null;
  /** The current human pin, resolved against the current document inventory. */
  pagePin?: (page: string) => Promise<DocumentActTarget | null>;
};
const sources: Sources = {
  heads: null,
  acquired: () => null,
  acquiredSession: () => null,
};
/** Bound at boot: independent device/Page targets, acquisition evidence and the run registry. */
export const bindControl = (bound: Partial<Sources>) => void Object.assign(sources, bound);
export const documentAcquisition = (lifetime: DocumentActTarget) => sources.acquired(lifetime);
export const subscribeRunChanges = (listener: () => void) =>
  sources.runs?.subscribe(listener) ?? (() => {});
export const assertRunAdmission = (origin: Origin) => {
  if (origin.caller.kind !== "pea") return;
  if (!sources.runs) throw refuse("run.none", "/actions", "No Pea run owns this write.");
  if (!origin.run || !origin.root)
    throw refuse(
      "run.none",
      "/actions",
      "This Pea process is not inside a running turn, so it has no run. Send the command from a tool call or shell of the current turn.",
    );
  try {
    sources.runs.assertOpen(origin);
  } catch (error) {
    throw refuse("run.closed", "/actions", String(error));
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
/** The head a thread carries now; null before the head store is bound. */
export const threadHead = (thread: string): ThreadHead | null => sources.heads?.(thread) ?? null;
export const callerThread = (caller: Caller): string | null =>
  caller.kind === "pea"
    ? caller.thread
    : caller.kind === "external-mcp" && caller.device
      ? (sources.deviceThread?.(caller.device) ?? null)
      : null;
export const subscribeHeads = (notify: () => void) =>
  sources.subscribeHeads?.(notify) ?? (() => {});

/** A document as a caller names it: the key, with the fence when it names one exact open lifetime. */
type Named = { readonly key: DocumentKey; readonly fence?: OpenFence };
const exact = (named: Named): DocumentActTarget | null =>
  named.fence ? { key: named.key, fence: named.fence } : null;
const sameRef = (held: DocumentActTarget, named: Named) =>
  held.key === named.key && !!named.fence && sameOpenFence(held.fence, named.fence);
const refText = (ref: Named) => ref.key;

/** The admission a human gave this exact lifetime among a thread's targets; null when none holds. */
const admissionOn = (thread: string, lifetime: Named) =>
  sources
    .heads?.(thread)
    .targets.find(
      (target) => target.admission !== null && sameRef(target.admission.lifetime, lifetime),
    )?.admission ?? null;

/**
 * A script run's footprint, admitted: its target alone. Departs from ADR 0017 rule 7 (K9, authority
 * over every open document): native code now fences a run to its target, rolling back whatever it
 * commits in any other document that was open when it started (`RevitScriptExecutionService`
 * `SiblingFence`, fresh Revit 2025, 2026-11-14), so a sibling needs no authority. The boundary that
 * still holds: the target needs write authority unless the run is a consented ReadOnly read
 * (ADR 0043), which has no footprint.
 */
export function admitScript(
  caller: Caller,
  target: Named,
  door: string,
  readOnly: boolean,
): Footprint {
  if (readOnly && readConsent(caller, target)) return [];
  if (caller.kind !== "human") admitCrossing(caller, { kind: "document", ...target }, door);
  return [{ kind: "document", key: target.key }];
}

/* ── The crossing ─────────────────────────────────────────────────────────────────────── */

/**
 * A script whose requested mode is ReadOnly (the contract default). Revit rolls back its changes to
 * the target document, so the target needs no write authority, and the native sibling fence rolls
 * back a commit on any other open document (`admitScript`). It is a read for Pea, a human and a
 * Page pinned by a human to this exact document.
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

/** Who may run a ReadOnly script on `target` without write authority; a person's pin consents only to its own lifetime. */
const readConsent = (caller: Caller, target?: Named): boolean => {
  const consent = caller.kind === "page" ? pageDoors.get(caller)?.readConsent : null;
  return (
    caller.kind === "human" ||
    (caller.kind === "pea" && !!target) ||
    !!(consent && target && sameRef(consent, target))
  );
};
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
      `Refused at ${door}: no caller context. Anonymous loopback calls are read-only; run this from Pea, the web app, or a bound Page.`,
    );
  if (caller.kind === "page") {
    const admitted = pageDoors.get(caller);
    if (!admitted)
      throw refuse(
        "page.use-page-door",
        door,
        `Pages act through ${pageActDoor(caller.page)}, not ${door}.`,
      );
    const reads =
      scriptReads &&
      destination.kind === "document" &&
      admitted.readConsent !== null &&
      sameRef(admitted.readConsent, destination);
    return admitPage(
      admitted.slot,
      destination,
      admitted.door,
      reads,
      admitted.readConsent ? { page: caller.page, target: admitted.readConsent } : undefined,
    );
  }
  if (caller.kind === "human") return { kind: "human" };
  if (caller.kind === "external-mcp" && caller.device) {
    const thread = callerThread(caller);
    if (!thread || destination.kind !== "document")
      throw refuse(
        "grant.context-cannot-hold",
        door,
        "This MCP device needs a host-approved thread that targets this exact document.",
      );
    const lifetime = "fence" in destination ? destination : lastReadAct(caller, destination.key);
    return {
      ...admitTarget(thread, { kind: "document", ...lifetime }, door),
      device: caller.device,
    };
  }
  if (caller.kind === "service" || caller.kind === "external-mcp")
    throw refuse(
      "grant.context-cannot-hold",
      door,
      `Refused at ${door}: ${caller.kind} has no product write authority.`,
    );
  if (
    destination.kind === "host" ||
    destination.kind === "sdk-session" ||
    (scriptReads && destination.kind === "document")
  )
    return null;
  const acquired = acquisitionBasis(destination);
  if (acquired) return acquired;
  // Pea product capability is independent of thread targets. Nothing asks a person here: the three
  // guarded acts return "held" at their own doors (ADR 0038, guards.ts).
  return null;
}

/**
 * A write to your Revit through a thread's targets: the exact lifetime a human added (ADR 0021).
 * A thread targets documents, never a session.
 */
function admitTarget(
  thread: string,
  destination: Extract<ExecutionTarget, { kind: "session" | "document" }>,
  door: string,
): Extract<Basis, { kind: "grant" }> {
  if (destination.kind === "session")
    throw refuse(
      "grant.required",
      door,
      `Refused at ${door}: this would act on your Revit session '${destination.session}', and a thread targets documents, never a session.`,
    );
  const admission = admissionOn(thread, destination);
  if (admission)
    return {
      kind: "grant",
      thread,
      headRevision: admission.revision,
      lifetime: admission.lifetime,
    };
  const lifetime = exact(destination);
  throw refuse(
    "grant.required",
    door,
    `Refused at ${door}: this Page or device would write document ${refText(destination)}, which thread ${thread} does not target. Add it to that thread's documents in the composer or bind a copy.`,
    {
      remedy: "Add the document to this thread in the composer.",
      ...(lifetime ? { lifetime } : {}),
    },
  );
}

/* ── Page doors (D9/D10) ──────────────────────────────────────────────────────────────── */

/**
 * A Page writes as itself under its slot: a thread slot on the documents a human added to that
 * thread, a person's pin on its exact resolved lifetime (ADR 0043), an agent pin on acquired
 * documents only, no slot never. `door` is the page's own
 * `/pages/<slug>/act`. The access switch is Pea's, not a Page's.
 */
export function admitPage(
  slot: PageChoice,
  destination: ExecutionTarget,
  door: string,
  reads = false,
  pin?: { page: string; target: DocumentActTarget },
): Basis | null {
  if (slot.kind === "none")
    throw refuse(
      "page.unbound",
      door,
      `Refused at ${door}: this Page has no target. Bind it to a thread or pin a document from the chip.`,
    );
  if (reads || destination.kind === "host" || destination.kind === "sdk-session") return null;
  // ADR 0043 supersedes 0017 rule 8 only for a person's pin, never for another lifetime.
  if (
    slot.kind === "pinned" &&
    pin &&
    destination.kind === "document" &&
    sameRef(pin.target, destination)
  )
    return { kind: "person-pin", page: pin.page, boundBy: "human", lifetime: pin.target };
  const acquired = pin ? null : acquisitionBasis(destination);
  if (acquired) return acquired;
  if (slot.kind === "pinned") {
    const lifetime = destination.kind === "document" ? exact(destination) : null;
    throw refuse(
      "grant.required",
      door,
      `Refused at ${door}: a pinned Page writes only documents Pea acquired, and ${destination.kind === "session" ? `session '${destination.session}'` : `document ${destination.key}`} is not one. Bind this Page to a thread that targets it.`,
      lifetime ? { lifetime } : {},
    );
  }
  return admitTarget(slot.thread, destination, door);
}

/**
 * The page doors cross through the host's own `/actions` and `/call` under one context minted per
 * request. Only a caller minted here is admitted under a slot; a page's own browser request to
 * `/actions` (a Referer-minted `page`) is `page.use-page-door`.
 */
const pageDoors = new WeakMap<
  Caller,
  { slot: PageChoice; door: string; readConsent: DocumentActTarget | null }
>();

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
  slot: PageChoice,
  door: string,
  humanBound: boolean,
  target: DocumentActTarget | null,
) {
  const caller: Caller = { kind: "page", page };
  const token = randomBytes(24).toString("base64url");
  contexts.set(token, caller);
  pageDoors.set(caller, {
    slot,
    door,
    readConsent: humanBound && slot.kind === "pinned" ? target : null,
  });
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
 * D4: the step-begin and native-dispatch check. A grant basis holds while its thread still targets that exact lifetime
 * under the same admission; a Full-access basis while the switch stays Full or a human has since
 * added the document; a document acquisition while that acquisition still holds that exact
 * lifetime; a person's pin while its current human binding resolves to that exact lifetime.
 */
export async function live(basis: Basis | null, door = "step begin"): Promise<Refused | null> {
  if (basis?.kind === "person-pin") {
    const pin = await sources.pagePin?.(basis.page);
    return pin && sameRef(pin, basis.lifetime)
      ? null
      : refuse(
          "grant.revoked",
          door,
          `Refused at ${door}: this Page no longer has a person's pin on the admitted document.`,
          { lifetime: basis.lifetime },
        );
  }
  if (basis?.kind === "grant" && basis.device) {
    try {
      if (sources.deviceThread?.(basis.device) !== basis.thread)
        return refuse(
          "grant.revoked",
          door,
          "This device no longer holds the admitted thread binding.",
        );
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return error;
    }
  }
  if (basis?.kind === "acquisition" && basis.scope.kind === "document")
    return sources.acquired(basis.scope.lifetime) === basis.id
      ? null
      : refuse(
          "acquisition.unproven",
          door,
          `Refused at ${door}: acquisition '${basis.id}' no longer holds ${refText(basis.scope.lifetime)} (closed, released, or no longer certified independent).`,
          { lifetime: basis.scope.lifetime },
        );
  if (basis?.kind === "full-access")
    return refuse(
      "grant.revoked",
      door,
      "Legacy Full-access approval is historical evidence only; submit a new explicit command under the current run",
      { lifetime: basis.lifetime },
    );
  if (basis?.kind !== "grant") return null;
  return admissionOn(basis.thread, basis.lifetime)?.revision === basis.headRevision
    ? null
    : refuse(
        "grant.revoked",
        door,
        `Refused at ${door}: ${refText(basis.lifetime)} was removed from thread ${basis.thread}'s documents. Native work already dispatched finishes; queued work does not start. Authored Work is retained. Add the document again to write it.`,
        { lifetime: basis.lifetime },
      );
}

/* ── Removal ──────────────────────────────────────────────────────────────────────────── */

type RevokeListener = (thread: string, lifetime: DocumentActTarget) => void;
const revokeListeners = new Set<RevokeListener>();
const pagePinRevokeListeners = new Set<(page: string) => void>();
export function onPagePinRevoke(listener: (page: string) => void): () => void {
  pagePinRevokeListeners.add(listener);
  return () => void pagePinRevokeListeners.delete(listener);
}
/** E2's queue sweep registers here; the head store fires it when a human removes an added document. */
export function onRevoke(listener: RevokeListener): () => void {
  revokeListeners.add(listener);
  return () => void revokeListeners.delete(listener);
}
export function emitRevoke(thread: string, lifetime: DocumentActTarget) {
  for (const listener of revokeListeners) listener(thread, lifetime);
}
/** A Page binding change fences dispatch synchronously, including an in-flight pin read. */
export function emitPagePinRevoke(page: string) {
  for (const listener of pagePinRevokeListeners) listener(page);
}
