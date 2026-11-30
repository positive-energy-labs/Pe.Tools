import { randomUUID } from "node:crypto";
import {
  actionReceiptSchema,
  capabilityActOutcomeSchema,
  doCapabilityKindOf,
  pageOpenUrl,
  parseContributionKey,
  parseRouteKey,
  type Caller,
  type Capability,
  type CapabilityActOutcome,
  type CapabilityActRequest,
  type CapabilityDestination,
} from "@pe/agent-contracts";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  type CapabilityIntent,
  resolveDocumentScope,
  runCapability,
} from "../../../packages/mcps/src/shared/admission.ts";
import type { HostOperationCallResult } from "../../../packages/mcps/src/shared/host-rpc-caller.ts";
import { recoverAction } from "../../../packages/mcps/src/shared/action-client.ts";
import { Refused } from "@pe/host-internal/refused";

export const actRefusal = (code: string, reason: string): CapabilityActOutcome => ({
  kind: "refused",
  refused: true,
  code,
  reason,
});

const capabilityScope = (target: CapabilityActRequest["target"]): HostSessionScope => {
  switch (target?.kind) {
    case "document":
      return {
        documentKey: target.key,
        bridgeSessionId: target.session,
        documentFence: "fence" in target ? target.fence : undefined,
      };
    case "session":
      return { bridgeSessionId: target.session };
    case "sdk-session":
      return { session: target.selection };
    default:
      return {};
  }
};

type ScriptSource = { mode?: import("@pe/agent-contracts").ScriptMode; sourceBundle: unknown };
function executionOutcome(key: string, raw: unknown, immediate: unknown): CapabilityActOutcome {
  if (raw && typeof raw === "object" && "state" in raw && raw.state === "detached")
    return actRefusal(
      "capability.pending",
      `The result is still unconfirmed. Recover the original action ${"id" in raw ? raw.id : ""}.`,
    );
  const receipt = actionReceiptSchema.safeParse(raw).data;
  if (key.startsWith("revit:")) {
    const commandId = key.slice("revit:".length);
    const result = receipt?.state === "succeeded" ? receipt.result : undefined;
    return result &&
      typeof result === "object" &&
      (("posted" in result && result.posted === true) ||
        (!("posted" in result) && "commandId" in result && result.commandId === commandId))
      ? { kind: "posted", commandId }
      : actRefusal("capability.post-unconfirmed", "Revit has not confirmed the post.");
  }
  return capabilityActOutcomeSchema.parse({
    kind: "executed",
    result: receipt ? { kind: "receipt", receipt } : { kind: "immediate", data: immediate ?? null },
  });
}

export type CapabilityActPorts = {
  hostBaseUrl: string;
  rows(scope: HostSessionScope): Promise<readonly Capability[]>;
  pages(scope: HostSessionScope): Promise<readonly Capability[]>;
  script(key: string, scope: HostSessionScope): Promise<ScriptSource | undefined>;
  tool(route: string): { address: string } | undefined;
  open(
    destination: CapabilityDestination,
    request: CapabilityActRequest,
    caller: Caller,
  ): Promise<boolean>;
};

export async function actCapability(
  request: CapabilityActRequest,
  caller: Caller,
  ports: CapabilityActPorts,
): Promise<CapabilityActOutcome> {
  const { key, target, input = {} } = request;
  const kind = doCapabilityKindOf(key);
  const scope = capabilityScope(target);
  if (!kind) return actRefusal("capability.not-actionable", `'${key}' is not a Do key.`);
  if (key === "op:revit.apply.command.execute")
    return actRefusal("capability.not-actionable", "Use the Revit command's catalog key.");
  try {
    if (kind === "tool" || kind === "page") {
      let destination: CapabilityDestination;
      if (kind === "tool") {
        const { route } = parseRouteKey(key)!;
        const registered = ports.tool(route);
        if (!registered)
          return actRefusal("capability.unavailable", `Tool '${route}' is unavailable.`);
        const href =
          registered.address +
          (target?.kind === "document" ? `?target=${encodeURIComponent(target.key)}` : "");
        destination = { kind, route, href };
      } else {
        const href = pageOpenUrl(key)!;
        if (!(await ports.pages(scope)).some((row) => row.key === key && row.kind === kind))
          return actRefusal("capability.unavailable", `Page '${key}' is unavailable.`);
        destination = { kind, key, href };
      }
      return (await ports.open(destination, request, caller))
        ? { kind: "opened", destination }
        : actRefusal("capability.no-surface", "No destination surface acknowledged the open.");
    }
    let operation = key.slice(3);
    let payload: Record<string, unknown> = input;
    const scriptInput = {
      ...(input.input === undefined ? {} : { input: input.input }),
      ...(input.timeoutSeconds === undefined ? {} : { timeoutSeconds: input.timeoutSeconds }),
    };
    if (request.id && (kind === "revit" || kind === "script")) {
      const recovered = await recoverAction(
        request.id,
        kind === "revit" ? "revit.apply.command.execute" : key,
        kind === "revit"
          ? { commandId: key.slice("revit:".length) }
          : { ...scriptInput, ...(request.mode === "full" ? {} : { permissionMode: "ReadOnly" }) },
        target?.kind === "document" ? target.key : target,
        ports.hostBaseUrl,
        undefined,
        scope.bridgeSessionId,
      );
      if (recovered) return executionOutcome(key, recovered, recovered);
    }
    if (kind === "script") {
      const source = await ports.script(key, scope);
      if (!source) return actRefusal("capability.unavailable", `Script '${key}' is unavailable.`);
      operation = "scripting.execute";
      payload = {
        sourcePath: parseContributionKey(key)!.path,
        sourceBundle: source.sourceBundle,
        permissionMode: request.mode === "full" ? (source.mode ?? "WriteTransaction") : "ReadOnly",
        ...scriptInput,
      };
    }
    if (kind === "revit") {
      operation = "revit.apply.command.execute";
      payload = { commandId: key.slice("revit:".length) };
      const row = (await ports.rows(scope)).find((row) => row.key === key && row.kind === kind);
      if (
        row?.availability?.state !== "available" ||
        !row.principal.some((actor) => actor === caller.kind)
      )
        return actRefusal("capability.unavailable", `Revit command '${key}' is unavailable.`);
    }
    if (operation === "family.temporary.acquire" && caller.kind === "pea")
      return actRefusal("capability.no-owner", "No turn-owned release is available.");
    const context = { ...scope, hostBaseUrl: ports.hostBaseUrl };
    let door: CapabilityIntent["door"] | undefined;
    const raw = await runCapability(operation, payload, {
      ...context,
      actionId: request.id ?? randomUUID(),
      receipt: true,
      resolveTarget: (intent) => {
        door = intent.door;
        return scope.documentKey &&
          !scope.documentFence &&
          intent.needs !== "session" &&
          intent.needs !== "nothing"
          ? resolveDocumentScope(scope.documentKey, context)
          : Promise.resolve(scope);
      },
    });
    const call = door === "call" ? (raw as HostOperationCallResult) : undefined;
    if (call?.ok === false) return actRefusal("capability.call-refused", call.message);
    return executionOutcome(key, raw, call?.ok ? call.response : raw);
  } catch (error) {
    if (error instanceof Refused) return actRefusal(error.refusal.code, error.refusal.reason);
    return actRefusal("capability.failed", error instanceof Error ? error.message : String(error));
  }
}
