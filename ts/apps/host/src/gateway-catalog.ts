import { Effect, Schema } from "effect";
import {
  shellTimelineActor,
  type Caller,
  type DocumentActTarget,
  type DocumentKey,
  type ExecutionTarget,
  type Footprint,
  type Principal,
} from "@pe/host-contracts/agent";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { HOST_CONTRACT_VERSION } from "@pe/host-contracts/contracts";
import { Refused, RequestIdentity, type FleetRoster, type RevitRead } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import { randomUUID } from "node:crypto";
import { pairedDevice } from "./page-identity.ts";

export { pairedDevice };

/*
 * The door policy every HTTP door shares: who may call which operation, and what it runs on. Pure
 * functions of the caller, the key and the fleet roster; every refusal is the core `Refused`, so a
 * door answers it with its own status and its dotted code in `x-pe-refusal`. Write admission itself
 * is not here: it is `writer(identity)` in `@pe/host-core`, the only mint of a `Writer`.
 */

type GeneratedOperation = (typeof hostOpCatalog)[number];
const generatedByKey = new Map<string, GeneratedOperation>(
  hostOpCatalog.map((operation) => [operation.key, operation]),
);

export const REFUSAL_HEADER = "x-pe-refusal";
export const refusalHeaders = (code: string) => ({ [REFUSAL_HEADER]: code });

const refuse = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

const boundOperationsSchema = Schema.Struct({
  hostContractVersion: Schema.Number,
  keys: Schema.Array(Schema.String),
});

/**
 * A Revit session's `host.ops.catalog` answer joined to the generated catalog, which owns every
 * row's schemas and metadata (HostProtocol 58). A key the generated catalog does not know, or another
 * contract version, means the host and the Revit add-in come from different builds: refused, named.
 */
export function boundOperations(value: unknown): readonly GeneratedOperation[] {
  const answer = Schema.decodeUnknownSync(boundOperationsSchema)(value);
  if (answer.hostContractVersion !== HOST_CONTRACT_VERSION)
    throw refuse(
      "operation.contract",
      409,
      `Revit speaks host contract ${answer.hostContractVersion} and this host speaks ${HOST_CONTRACT_VERSION}; rebuild the one that is behind.`,
    );
  const unknown = answer.keys.filter((key) => !generatedByKey.has(key));
  if (unknown.length)
    throw refuse(
      "operation.contract",
      409,
      `Revit binds operations this host's generated catalog does not know: ${unknown.join(", ")}. Regenerate the catalog (pnpm --filter @pe/host-contracts codegen) or rebuild the Revit add-in.`,
    );
  return answer.keys.flatMap((key) => generatedByKey.get(key) ?? []);
}

/** One rule for /call and /actions: a declared human-only op refuses every other caller. */
export function requireEligibleCaller(
  definition: { key: string; principal?: readonly Principal[] },
  caller: Caller,
  door: string,
) {
  if (definition.principal && !definition.principal.some((principal) => principal === caller.kind))
    throw refuse(
      "human.only",
      403,
      `Refused at ${door}: '${definition.key}' is unavailable to ${caller.kind} callers.`,
    );
}

function assertExplicitDocumentKey(key: string, needs: string, documentKey?: string | null): void {
  if (!isTsOnlyOperationKey(key) && needs !== "nothing" && needs !== "session" && !documentKey)
    throw refuse(
      "read.target",
      409,
      "A matching exact open document lifetime is required; no active-document fallback",
    );
}

/**
 * The exact target an operation runs on, resolved against the fleet roster: a host-local key runs on
 * the host; a session-scoped one on the named session; a document-scoped one on the one open
 * lifetime of the named key in that session. There is no active-document fallback.
 *
 * Departs from the old bridge-snapshot resolution, which also refused a family op on a project
 * document: `FleetDocument` does not carry the family/project bit, so that check is Revit's
 * (it refuses the wrong document kind natively). The boundary that still holds: an unopened,
 * closed or ambiguous key refuses here, before anything is dispatched.
 */
export function gatewayTarget(
  key: string,
  needs: string,
  roster: FleetRoster,
  session?: string,
  documentKey?: string,
): Exclude<ExecutionTarget, { kind: "sdk-session" }> {
  if (isTsOnlyOperationKey(key)) return { kind: "host" };
  const sessions = session
    ? roster.sessions.filter((row) => row.sessionId === session)
    : roster.sessions;
  if (!sessions.length)
    throw refuse("no-revit-session", 503, "An SDK-resolved attachment is required");
  if (needs === "nothing" || needs === "session") {
    if (sessions.length > 1)
      throw refuse("session-ambiguous", 409, "More than one Revit session is connected; name one.");
    return { kind: "session", session: sessions[0]!.sessionId };
  }
  const held = documentKey
    ? roster.documents.filter(
        (document) =>
          document.act.key === documentKey &&
          sessions.some((row) => row.sessionId === document.sessionId),
      )
    : [];
  const [document, ...more] = held;
  if (!document || more.length)
    throw refuse(
      "read.target",
      409,
      "A matching exact open document lifetime is required; no active-document fallback",
    );
  if (needs === "project" && document.isFamilyDocument === true)
    throw refuse("read.target", 409, `'${key}' requires a project document, not a family.`);
  if (needs === "family" && document.isFamilyDocument === false)
    throw refuse("read.target", 409, `'${key}' requires a family document, not a project.`);
  return { kind: "document", ...document.act, session: document.sessionId };
}

/** Resolve one operation's catalog metadata (host-local or generated + live Revit bound catalog). */
export async function operationDefinition(
  key: string,
  revitRead?: RevitRead["Service"],
  sessionId?: string,
) {
  const local = tsOnlyOperationCatalog.find((row) => row.key === key);
  if (local) return local;
  const generated = generatedByKey.get(key);
  if (!generated) throw refuse("read.contract", 404, `Generated metadata unavailable for '${key}'`);
  if (!revitRead || !sessionId) return generated;
  // effect-edge: island, phase 5
  const answer = await Effect.runPromise(
    revitRead
      .native("host.ops.catalog", {
        via: null,
        request: {},
        target: { kind: "session", session: sessionId },
      })
      .pipe(
        Effect.provide(FeedDepsNoopLayer),
        Effect.provideService(RequestIdentity, {
          requestId: randomUUID(),
          caller: { kind: "human", via: "local" },
          readOnly: true,
        }),
      ),
  );
  const bound = boundOperations(answer.body).find((row) => row.key === key);
  if (!bound)
    throw refuse(
      "operation.unavailable",
      409,
      `Operation '${key}' is not bound by the connected Revit session.`,
    );
  return bound;
}

/* ── Caller policy (moved here from the deleted control module) ─────────────────────────── */

/** What Pe.App's `TsHostCallClient` asks with no context: host-local Pod reads for native scripts. */
const ANONYMOUS_CALL_KEYS = new Set(["pod.list", "pod.capture"]);

/** At /call an anonymous caller runs only the add-in's two Pod reads; every other key refuses. */
export function admitAnonymousCall(caller: Caller, key: string): void {
  if (caller.kind === "anonymous" && !ANONYMOUS_CALL_KEYS.has(key))
    throw refuse(
      "context.missing",
      401,
      `Refused at /call: an anonymous caller may only read Pods, not '${key}'.`,
    );
}

/**
 * A script whose requested mode is ReadOnly (the contract default). Revit rolls back its changes to
 * the target document and the native sibling fence rolls back a commit on any other open document,
 * so the target needs no write authority. It is a read for a human, and for Pea or a Page that
 * names its target (ADR 0062). NoTransaction and WriteTransaction are always writes.
 */
export const readsOnly = (key: string, input: unknown): boolean => {
  if (key !== "scripting.execute") return false;
  const run = (input ?? {}) as { permissionMode?: unknown; sourcePath?: unknown };
  // A Pod entrypoint run that names no mode takes the mode pod.json declares (native
  // `PodManifest.ModeFor`), which may write, so it is a read only when it says ReadOnly. Inline
  // source defaults to ReadOnly.
  return run.sourcePath == null
    ? (run.permissionMode ?? "ReadOnly") === "ReadOnly"
    : run.permissionMode === "ReadOnly";
};

/** Only authenticated human and Pea invocations author shared Work. */
export const workActorOf = (caller: Caller) => {
  const actor = shellTimelineActor(caller);
  if (actor.kind === "human" || actor.kind === "pea") return actor;
  throw refuse(
    caller.kind === "page" ? "page.use-page-door" : "context.missing",
    403,
    "Shared Work edits require a human or Pea invocation; trust-adapter callers cannot author as Pea",
  );
};

/** A human-only door: anonymous is `context.missing`, any other caller `human.only`. */
export function requireHuman(caller: Caller, door: string, what: string) {
  if (caller.kind === "human") return caller;
  throw caller.kind === "anonymous"
    ? refuse(
        "context.missing",
        401,
        `Refused at ${door}: no caller context; ${what} is a human act.`,
      )
    : refuse(
        "human.only",
        403,
        `Refused at ${door}: ${what} is human-only; ${caller.kind} calls are refused.`,
      );
}

/** Who may run a ReadOnly script on `target` without write authority. A Page reads as Pea does. */
export const consentedRead = (
  caller: Caller,
  key: string,
  input: unknown,
  target?: { readonly key: string },
): boolean =>
  // TODO(readonly-script-isolation): docs/features/routes/LEDGER.md#s7-d090a2a7d4 User ruling
  // 2026-10-29: Pea ReadOnly scripts must run without approval; do not restore blanket approval.
  readsOnly(key, input) &&
  (caller.kind === "human" ||
    ((caller.kind === "pea" || caller.kind === "page" || pairedDevice(caller)) && !!target));

/** Admit a script action on `target`, returning its document footprint (empty for ReadOnly reads). */
export function admitScript(
  caller: Caller,
  target: { readonly key: DocumentKey; readonly fence?: DocumentActTarget["fence"] },
  door: string,
  readOnly: boolean,
): Footprint {
  const readConsent =
    caller.kind === "human" ||
    caller.kind === "pea" ||
    caller.kind === "page" ||
    pairedDevice(caller);
  if (readOnly && readConsent) return [];
  if (caller.kind === "anonymous")
    throw refuse("context.missing", 401, `Refused at ${door}: no caller context.`);
  if (caller.kind === "service" || (caller.kind === "external-mcp" && !pairedDevice(caller)))
    throw refuse(
      "grant.context-cannot-hold",
      403,
      `Refused at ${door}: ${caller.kind === "service" ? "service callers have no product write authority" : "an MCP client writes only once a person pairs it in Sharing settings"}.`,
    );
  if (caller.kind === "page" && caller.load)
    throw refuse("page.use-page-door", 403, `Pages act through their Page door, not ${door}.`);
  if (!target.fence)
    throw refuse("grant.required", 403, "A script write requires an exact document fence.");
  return [{ kind: "document", key: target.key }];
}
