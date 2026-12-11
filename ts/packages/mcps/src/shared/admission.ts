import { readFamilyCapture } from "./family-read-client.ts";
import { productAdmissionPreflights } from "../pea/guides.generated.ts";
import { isReadEffect } from "@pe/host-contracts/contracts";
/** Catalog selection is an adapter; immutable request retention and execution belong to shared owners. */
import {
  scheduleReads,
  actionControls,
  familyReads,
  instancesReading,
  workKeySchema,
  workHandleSchema,
  documentKeySchema,
  type WorkHandle,
  type ActionControlKey,
  type ScheduleReadKey,
  type FamilyReadKey,
  type DocumentExecutionTarget,
  type ExecutionTarget,
  type ActionNeed,
  type CapabilityNeeds,
} from "@pe/host-contracts/agent";
import {
  commands,
  commandTarget,
  type SemanticActionKey,
} from "../pea/product-actions.generated.ts";
import {
  isTsOnlyOperationKey,
  tsOnlyOperationCatalog,
} from "../pea/product-operations.generated.ts";
import { HostRpcCaller } from "./host-rpc-caller.ts";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import type { HostOperationDefinition } from "@pe/host-contracts/contracts";
import { readScheduleCapture } from "./schedule-client.ts";
import { actionResult, submitAction, controlAction, recoverAction } from "./action-client.ts";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { contextFetch as fetch } from "@pe/runtime/context";
import { resolveDocumentKey } from "@pe/host-contracts/agent/target";

export interface AdmissionContext extends HostSessionScope {
  hostBaseUrl: string;
  actionId?: string;
  timeoutMs?: number;
  receipt?: boolean;
  beforeAdmission?: (id: string) => Promise<void>;
  /** Adapter target selection is lazy: an original-id retry never re-resolves current state. */
  resolveTarget?: (intent: CapabilityIntent) => Promise<HostSessionScope>;
}
export type CapabilityIntent = {
  door: "command" | "call" | "schedule-read" | "family-read" | "instances-read";
  needs: string;
  mutates: boolean;
};
export const CANCEL_KEY = "op.cancel";
const caller = (context: AdmissionContext) => new HostRpcCaller(context);

/** Effects select the door for both host-local and native operations. */
export const opWrites = (op: Pick<HostOperationDefinition, "key" | "effect">): boolean =>
  !isReadEffect(op.effect);

export async function readCapabilityIntent(
  key: string,
  context: AdmissionContext,
  definition?: { mutates: boolean; needs: ActionNeed },
): Promise<CapabilityIntent> {
  if (Object.hasOwn(commands, key)) {
    const command = commands[key as SemanticActionKey];
    return { door: "command", needs: command.needs, mutates: command.effect === "command" };
  }
  if (Object.hasOwn(actionControls, key)) {
    const control = actionControls[key as ActionControlKey];
    return { door: "command", needs: control.needs, mutates: control.effect === "command" };
  }
  if (Object.hasOwn(familyReads, key))
    return { door: "family-read", needs: familyReads[key as FamilyReadKey].needs, mutates: false };
  if (key === "instances.read") return { door: "instances-read", needs: "nothing", mutates: false };
  if (Object.hasOwn(scheduleReads, key))
    return {
      door: "schedule-read",
      needs: scheduleReads[key as ScheduleReadKey].needs,
      mutates: false,
    };
  if (key === CANCEL_KEY) return { door: "call", needs: "nothing", mutates: false };
  const local = tsOnlyOperationCatalog.find((row) => row.key === key);
  if (local)
    return {
      door: opWrites(local) ? "command" : "call",
      needs: local.needs,
      mutates: opWrites(local),
    };
  const catalog = definition ? undefined : await caller(context).catalog();
  const selected = definition ?? catalog?.ops.find((row) => row.key === key);
  if (!selected?.needs)
    throw Error(
      catalog?.bridgeCatalogError ?? `Operation '${key}' is unavailable in the selected catalog`,
    );
  const mutates = "mutates" in selected ? selected.mutates : opWrites(selected);
  return {
    door: mutates ? "command" : "call",
    needs: selected.needs === "nothing" && !isTsOnlyOperationKey(key) ? "session" : selected.needs,
    mutates,
  };
}

/**
 * Resolve a document address to its exact act against the host's live roster (ADR 0060). The
 * Caller supplies a key and can narrow it to an exact bridge session. The roster supplies the fence.
 * The host repeats the fence check on the Revit thread, so this is selection, not the guard.
 */
export async function resolveOpenDocument(
  documentKey: string,
  context: Pick<AdmissionContext, "hostBaseUrl" | "timeoutMs" | "bridgeSessionId">,
) {
  const key = documentKeySchema.parse(documentKey);
  const { sessions } = await new HostRpcCaller({
    hostBaseUrl: context.hostBaseUrl,
    timeoutMs: context.timeoutMs ?? 30_000,
    catalogOverride: tsOnlyOperationCatalog,
  }).call("bridge.sessions.list");
  const resolution = resolveDocumentKey(
    key,
    sessions
      .filter((session) => session.connected)
      .flatMap((session) =>
        (session.openDocuments ?? []).map((document) => ({
          key: documentKeySchema.safeParse(document.key).data ?? null,
          fence: document.fence ?? null,
          session: session.sessionId,
          isFamilyDocument: document.isFamilyDocument,
        })),
      ),
    context.bridgeSessionId,
  );
  if (resolution.kind === "ambiguous")
    throw Error(
      `Document key '${key}' is ambiguous: more than one open document reports it. Pass session from pe_find to choose one Revit session.`,
    );
  if (resolution.kind !== "resolved")
    throw Error(
      `Document key '${key}' is ${resolution.kind}: no open document reports it. Read open keys with \`pea find --kind document\`.`,
    );
  return { ...resolution.document, key };
}

export async function resolveDocumentScope(
  documentKey: string,
  context: Pick<AdmissionContext, "hostBaseUrl" | "timeoutMs" | "bridgeSessionId">,
  needs?: CapabilityNeeds,
): Promise<HostSessionScope> {
  const { key, fence, isFamilyDocument } = await resolveOpenDocument(documentKey, context);
  if (
    (needs === "project-document" && isFamilyDocument) ||
    (needs === "family-document" && !isFamilyDocument)
  )
    throw Error("Target choose: wrong-document-kind");
  if (!fence)
    throw Error(
      `Document key '${key}' is open but its roster row has no fence yet. Retry when the roster reports one.`,
    );
  return { bridgeSessionId: context.bridgeSessionId, documentKey: key, documentFence: fence };
}

/** Every document capability uses this check before its execution door. */
export function requireDocumentKey(needs: string, key: string | undefined): void {
  if (needs !== "nothing" && needs !== "session" && !documentKeySchema.safeParse(key).success)
    throw Error("Target choose: missing. Pass documentKey from pe_find.");
}

/** The document a context names: its key, and its fence once the roster published one. */
function contextDocument(
  context: Pick<AdmissionContext, "documentKey" | "documentFence" | "bridgeSessionId">,
): DocumentExecutionTarget | undefined {
  const key = documentKeySchema.safeParse(context.documentKey).data;
  if (!key) return undefined;
  const request = {
    kind: "document" as const,
    key,
    ...(context.bridgeSessionId ? { session: context.bridgeSessionId } : {}),
  };
  return context.documentFence ? { ...request, fence: context.documentFence } : request;
}
/** ADR 0060: a command is an act, and an act names its exact open lifetime. A key alone refuses. */
function requireAct(key: string, target: ExecutionTarget): ExecutionTarget {
  if (target.kind === "document" && !("fence" in target))
    throw Error(
      `'${key}' acts on a document and needs its open fence; a document key alone is an address`,
    );
  return target;
}

function targetFor(key: string, needs: string, context: AdmissionContext): ExecutionTarget {
  if (isTsOnlyOperationKey(key)) return { kind: "host" };
  if (needs === "nothing" || needs === "session") {
    if (!context.bridgeSessionId) throw Error(`'${key}' requires an exact Revit session`);
    return { kind: "session", session: context.bridgeSessionId };
  }
  const document = contextDocument(context);
  if (!document)
    throw Error(`'${key}' requires a document key; there is no active-document fallback`);
  return requireAct(key, document);
}

export async function runCapability(
  key: string,
  input: Record<string, unknown>,
  context: AdmissionContext,
  intent?: CapabilityIntent,
): Promise<unknown> {
  if (Object.hasOwn(actionControls, key))
    return controlAction(key as ActionControlKey, input, context.hostBaseUrl);
  // Decode the exposed command contract before recovery, prerequisite reads or admission.
  if (Object.hasOwn(commands, key)) {
    const command = commands[key as SemanticActionKey];
    requireDocumentKey(command.needs, context.documentKey);
    input = command.input.parse(input);
  }
  if (context.actionId && (!intent || intent.door === "command")) {
    // A retry is matched to its original by the frozen document key, never by a current lifetime.
    const recovered = await recoverAction(
      context.actionId,
      key,
      input,
      documentKeySchema.safeParse(context.documentKey).data,
      context.hostBaseUrl,
      context.timeoutMs ?? 30_000,
      context.bridgeSessionId,
    );
    if (recovered) return context.receipt ? recovered : actionResult(recovered);
  }
  intent ??= await readCapabilityIntent(key, context);
  if (context.resolveTarget) context = { ...context, ...(await context.resolveTarget(intent)) };
  requireDocumentKey(intent.needs, context.documentKey);
  const held = contextDocument(context);
  const documentKey = held?.key;
  if (intent.door === "schedule-read")
    return readScheduleCapture(
      key as ScheduleReadKey,
      input,
      documentKey,
      context.hostBaseUrl,
      context.bridgeSessionId,
    );
  if (intent.door === "family-read") {
    const { scope, ...value } = input;
    return readFamilyCapture(
      key as FamilyReadKey,
      value,
      workKeySchema.parse(scope),
      documentKey,
      context.hostBaseUrl,
      context.bridgeSessionId,
    );
  }
  if (intent.door === "instances-read") {
    const query = new URLSearchParams(
      Object.entries(instancesReading.input.parse(input))
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [
          key,
          typeof value === "object" ? JSON.stringify(value) : String(value),
        ]),
    );
    const response = await fetch(`${context.hostBaseUrl}/instances/readings?${query}`, {
      signal: AbortSignal.timeout(context.timeoutMs ?? 30_000),
    });
    if (!response.ok) throw Error(await response.text());
    return response.json();
  }
  if (intent.door === "call") {
    // The caller's own scope travels as given; a missing session is the host's session-required refusal.
    const host = caller(context);
    return context.receipt
      ? host.callOperation(key, input)
      : host.call(key as never, (Object.keys(input).length ? input : undefined) as never);
  }
  // Product prerequisites run before submission, so a refused probe is not a journal attempt.
  const asked = key === "sheet.plan" ? workHandleSchema.safeParse(input.work) : null;
  if (asked?.success) {
    const read = async (key: WorkHandle["key"]) => {
      const response = await createPeClient(context.hostBaseUrl, fetch).response("work.get", {
        params: { route: key.route },
        query:
          key.binding === "document"
            ? { target: key.target }
            : key.binding === "workspace"
              ? { work: key.work }
              : {},
      });
      if (!response.ok)
        throw Error(`Read route:${key.route} Work before preview (${response.status})`);
      // The read returns the stored Work's one handle; compare it, never a handle rebuilt from key and revision.
      const view = (await response.json()) as { doc: unknown; handle: unknown };
      return { doc: view.doc, handle: workHandleSchema.parse(view.handle) };
    };
    for (const preflight of productAdmissionPreflights)
      if (preflight.routes.includes(asked.data.key.route))
        await preflight.run(input, asked.data, read);
  }
  const id = context.actionId ?? crypto.randomUUID();
  await context.beforeAdmission?.(id);
  let action: Awaited<ReturnType<typeof submitAction>>;
  if (Object.hasOwn(commands, key)) {
    const target = requireAct(
      key,
      commandTarget(
        key,
        input,
        held ? { session: context.bridgeSessionId, target: held } : undefined,
      ),
    );
    action = await submitAction(
      { id, key, target, input },
      context.hostBaseUrl,
      context.timeoutMs ?? 30_000,
    );
  } else {
    // Only the caller names the session. An SDK session id the caller named is translated to its
    // bridge attachment by the host's catalog lookup; with nothing named the host picks nothing.
    const bridgeSessionId =
      context.bridgeSessionId ??
      (context.session && !isTsOnlyOperationKey(key)
        ? (await caller(context).catalog()).bridgeSessionId
        : undefined);
    action = await submitAction(
      {
        id,
        key,
        target: targetFor(key, intent.needs, { ...context, bridgeSessionId }),
        input,
      },
      context.hostBaseUrl,
      context.timeoutMs ?? 30_000,
    );
  }
  return context.receipt ? action : actionResult(action);
}
