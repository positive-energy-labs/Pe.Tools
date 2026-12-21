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
import { isHostOwnedNative } from "@pe/host-contracts/operation-types";
import { Effect, Schema } from "effect";
import { HOST_CONTRACT_VERSION } from "./build-stamp.ts";

import { Refused, RequestIdentity, type FleetRoster, type RevitRead } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import { randomUUID } from "node:crypto";
import { pairedDevice } from "./page-identity.ts";

export { pairedDevice };

type GeneratedOperation = (typeof hostOpCatalog)[number];
const generatedByKey = new Map<string, GeneratedOperation>(
  hostOpCatalog.map((operation) => [operation.key, operation]),
);

const refuse = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

const boundOperationsSchema = Schema.Struct({
  hostContractVersion: Schema.Number,
  keys: Schema.Array(Schema.String),
});

export function boundOperations(value: unknown): {
  readonly keys: readonly string[];
  readonly operations: readonly GeneratedOperation[];
} {
  const answer = Schema.decodeUnknownSync(boundOperationsSchema)(value);
  if (answer.hostContractVersion !== HOST_CONTRACT_VERSION)
    throw refuse(
      "operation.contract",
      409,
      `Revit speaks host contract ${answer.hostContractVersion} and this host speaks ${HOST_CONTRACT_VERSION}; rebuild the one that is behind.`,
    );
  const unknown = answer.keys.filter((key) => !generatedByKey.has(key) && !isHostOwnedNative(key));
  if (unknown.length)
    throw refuse(
      "operation.contract",
      409,
      `Revit binds operations this host's generated catalog does not know: ${unknown.join(", ")}. Regenerate the catalog (pnpm --filter @pe/host-contracts codegen) or rebuild the Revit add-in.`,
    );
  return {
    keys: answer.keys,
    operations: answer.keys.flatMap((key) => generatedByKey.get(key) ?? []),
  };
}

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
  const bound = boundOperations(answer.body).operations.find((row) => row.key === key);
  if (!bound)
    throw refuse(
      "operation.unavailable",
      409,
      `Operation '${key}' is not bound by the connected Revit session.`,
    );
  return bound;
}

const ANONYMOUS_CALL_KEYS = new Set(["pod.list", "pod.capture"]);

export function admitAnonymousCall(caller: Caller, key: string): void {
  if (caller.kind === "anonymous" && !ANONYMOUS_CALL_KEYS.has(key))
    throw refuse(
      "context.missing",
      401,
      `Refused at /call: an anonymous caller may only read Pods, not '${key}'.`,
    );
}

export const readsOnly = (key: string, input: unknown): boolean => {
  if (key !== "scripting.execute") return false;
  const run = (input ?? {}) as { permissionMode?: unknown; sourcePath?: unknown };
  return run.sourcePath == null
    ? (run.permissionMode ?? "ReadOnly") === "ReadOnly"
    : run.permissionMode === "ReadOnly";
};

export const workActorOf = (caller: Caller) => {
  const actor = shellTimelineActor(caller);
  if (actor.kind === "human" || actor.kind === "pea") return actor;
  throw refuse(
    caller.kind === "page" ? "page.use-page-door" : "context.missing",
    403,
    "Shared Work edits require a human or Pea invocation; trust-adapter callers cannot author as Pea",
  );
};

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

export const consentedRead = (
  caller: Caller,
  key: string,
  input: unknown,
  target?: { readonly key: string },
): boolean =>
  readsOnly(key, input) &&
  (caller.kind === "human" ||
    ((caller.kind === "pea" || caller.kind === "page" || pairedDevice(caller)) && !!target));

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
