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
  bridgeSessionFor,
  documentKeySchema,
  type WorkHandle,
  type ActionControlKey,
  type ScheduleReadKey,
  type FamilyReadKey,
  type ExecutionTarget,
  type ActionNeed,
} from "@pe/agent-contracts";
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
import { createPeClient } from "@pe/agent-contracts/pe-api";
import { contextFetch as fetch } from "@pe/runtime/context";

export interface AdmissionContext {
  hostBaseUrl: string;
  bridgeSessionId?: string;
  session?: HostSessionScope["session"];
  openDocumentId?: string;
  documentKey?: string;
  documentFence?: HostSessionScope["documentFence"];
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
  session?: string;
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
    session: catalog?.bridgeSessionId,
  };
}

function targetFor(key: string, needs: string, context: AdmissionContext): ExecutionTarget {
  if (isTsOnlyOperationKey(key)) return { kind: "host" };
  if (!context.bridgeSessionId) throw Error(`'${key}' requires an exact Revit session`);
  if (needs === "nothing" || needs === "session")
    return { kind: "session", session: context.bridgeSessionId };
  if (!context.openDocumentId)
    throw Error(`'${key}' requires an exact open document; there is no active-document fallback`);
  return {
    kind: "document",
    ref: { session: context.bridgeSessionId, openId: context.openDocumentId },
    ...(context.documentKey ? { key: documentKeySchema.parse(context.documentKey) } : {}),
    ...(context.documentFence ? { fence: context.documentFence } : {}),
  };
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
  if (Object.hasOwn(commands, key)) input = commands[key as SemanticActionKey].input.parse(input);
  if (context.actionId && (!intent || intent.door === "command")) {
    const target =
      context.bridgeSessionId && context.openDocumentId
        ? {
            kind: "document" as const,
            ref: { session: context.bridgeSessionId, openId: context.openDocumentId },
          }
        : undefined;
    const recovered = await recoverAction(
      context.actionId,
      key,
      input,
      context.documentKey ? documentKeySchema.parse(context.documentKey) : target,
      context.hostBaseUrl,
      context.timeoutMs ?? 30_000,
      async (session) =>
        bridgeSessionFor(
          session,
          (
            await new HostRpcCaller({
              hostBaseUrl: context.hostBaseUrl,
              timeoutMs: context.timeoutMs ?? 30_000,
              catalogOverride: tsOnlyOperationCatalog,
            }).call("bridge.sessions.list")
          ).sessions,
        ),
    );
    if (recovered) return context.receipt ? recovered : actionResult(recovered);
  }
  intent ??= await readCapabilityIntent(key, context);
  if (context.resolveTarget) context = { ...context, ...(await context.resolveTarget(intent)) };
  const document =
    context.bridgeSessionId && context.openDocumentId
      ? { session: context.bridgeSessionId, openId: context.openDocumentId }
      : undefined;
  const documentKey = documentKeySchema.safeParse(context.documentKey).data;
  if (intent.door === "schedule-read")
    return readScheduleCapture(key as ScheduleReadKey, input, documentKey, context.hostBaseUrl);
  if (intent.door === "family-read") {
    const { scope, ...value } = input;
    return readFamilyCapture(
      key as FamilyReadKey,
      value,
      workKeySchema.parse(scope),
      documentKey,
      context.hostBaseUrl,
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
    const host = caller({ ...context, bridgeSessionId: context.bridgeSessionId ?? intent.session });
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
    const destination = commandTarget(key, input, document);
    const target =
      destination.kind === "document" &&
      document &&
      destination.ref.session === document.session &&
      destination.ref.openId === document.openId
        ? targetFor(key, intent.needs, context)
        : destination;
    action = await submitAction(
      { id, key, target, input },
      context.hostBaseUrl,
      context.timeoutMs ?? 30_000,
    );
  } else {
    const session =
      intent.session ??
      context.bridgeSessionId ??
      (isTsOnlyOperationKey(key) ? undefined : (await caller(context).catalog()).bridgeSessionId);
    action = await submitAction(
      {
        id,
        key,
        target: targetFor(key, intent.needs, { ...context, bridgeSessionId: session }),
        input,
      },
      context.hostBaseUrl,
      context.timeoutMs ?? 30_000,
    );
  }
  return context.receipt ? action : actionResult(action);
}
