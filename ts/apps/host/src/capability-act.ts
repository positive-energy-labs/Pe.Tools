import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  actionReceiptSchema,
  capabilityActOutcomeSchema,
  capabilityPrincipals,
  documentActTargetSchema,
  doCapabilityKindOf,
  pageSlugOf,
  oneName,
  routeAddress,
  openerOf,
  jsonValue,
  type JsonValue,
  documentKeySchema,
  parseContributionKey,
  parseRouteKey,
  refusalSchema,
  type Caller,
  type ActionReceipt,
  type Capability,
  type CapabilityActOutcome,
  type CapabilityActRequest,
  type DocumentKey,
  type DocumentExecutionTarget,
  type PlaceOpenIdentity,
} from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { commands } from "@pe/product-catalog/actions";
import {
  type CapabilityIntent,
  resolveDocumentScope,
  runCapability,
} from "@pe/product-catalog/node/admission";
import { recoverAction } from "@pe/product-catalog/client/actions";
import { Refused } from "@pe/host-core";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { PackageDiscoveryExceeded } from "./pod-capture.ts";

/** An Internal native leaf is never a Do key of its own: only the command that declares it runs it. */
const internalLeafRefusal = (operationKey: string): string | null =>
  linkedCatalog().entries.get(operationKey)?.internal
    ? `Command '(none)' does not declare Internal leaf '${operationKey}'`
    : null;

export const actRefusal = (
  code: string,
  reason: string,
  actionId?: string,
): CapabilityActOutcome => ({
  kind: "refused",
  refused: true,
  code,
  reason,
  ...(actionId && { actionId }),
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

type ScriptSource = {
  mode?: import("@pe/host-contracts/agent").ScriptMode;
  sourceBundle: unknown;
};
function executionOutcome(key: string, raw: unknown, immediate: unknown): CapabilityActOutcome {
  if (raw && typeof raw === "object" && "state" in raw && raw.state === "detached")
    return actRefusal(
      "capability.pending",
      `The result is still unconfirmed. Recover the original action ${"id" in raw ? raw.id : ""}.`,
      "id" in raw && typeof raw.id === "string" ? raw.id : undefined,
    );
  const receipt = actionReceiptSchema.safeParse(raw).data;
  if (key.startsWith("revit:")) {
    const commandId = key.slice("revit:".length);
    const failure =
      receipt?.state === "incomplete"
        ? receipt.steps.findLast((step) => step.state === "failed")
        : receipt;
    if (failure?.state === "failed") {
      const unavailable = failure.issues?.find(
        (issue) =>
          issue.instancePath === "$.commandId" && issue.code === "RibbonCommandUnavailable",
      );
      if (unavailable) return actRefusal("revit.command.unavailable", unavailable.message);
      return actRefusal("revit.command.refused", failure.error);
    }
    // Also check older receipts, which could have succeeded before the journal checked the reply.
    const result = receipt?.state === "succeeded" ? receipt.result : undefined;
    return result &&
      typeof result === "object" &&
      "commandId" in result &&
      result.commandId === commandId
      ? { kind: "posted", commandId }
      : actRefusal(
          "capability.post-unconfirmed",
          receipt
            ? `Revit has not confirmed the post. Recover the original action ${receipt.id} before retrying.`
            : "Revit has not confirmed the post.",
          receipt?.id,
        );
  }
  return capabilityActOutcomeSchema.parse({
    kind: "executed",
    result: receipt ? { kind: "receipt", receipt } : { kind: "immediate", data: immediate ?? null },
  });
}

type CapabilityActOrigin = {
  readonly baseUrl: string;
  readonly release: () => void;
};

export type CapabilityActPorts = {
  /**
   * Caller-bound in-process door origin binder (`*.pe.invalid` -> `InProcDoor`, zero loopback HTTP),
   * or a string base URL for standalone tests.
   */
  hostBaseUrl: string | ((caller: Caller) => CapabilityActOrigin);
  postRevit(
    id: string,
    target: DocumentExecutionTarget,
    commandId: string,
    caller: Caller,
    parent?: string,
  ): Promise<ActionReceipt>;
  pages(scope: HostSessionScope): Promise<readonly Capability[]>;
  script(
    key: string,
    scope: HostSessionScope,
    page?: string,
  ): Promise<ScriptSource | { problem: string } | undefined>;
  tool(route: string): { address: string } | undefined;
  open(
    destination: {
      route: string;
      document: DocumentKey | null;
      fields: Record<string, JsonValue>;
      identity: PlaceOpenIdentity;
    },
    request: CapabilityActRequest,
    caller: Caller,
  ): Promise<CapabilityActOutcome>;
  /**
   * Whether this caller is a Page's pane press, which acts under its own fresh action id and is
   * never recovered by id. The page door owns pane presses; absent, no caller is one.
   */
  panePress?(caller: Caller): boolean;
};

export async function actCapability(
  request: CapabilityActRequest,
  caller: Caller,
  ports: CapabilityActPorts,
): Promise<CapabilityActOutcome> {
  const { key, target, input = {} } = request;
  const kind = doCapabilityKindOf(key);
  const scope = capabilityScope(target);
  const panePress = ports.panePress?.(caller) ?? false;
  if (!kind) return actRefusal("capability.not-actionable", `'${key}' is not a Do key.`);
  let operation = key.slice(3);
  // A registered journal command can share its key with an Internal native leaf.
  const privateLeaf =
    kind === "op" && !Object.hasOwn(commands, operation) && internalLeafRefusal(operation);
  if (privateLeaf) return actRefusal("capability.not-actionable", privateLeaf);
  if (
    kind === "revit" &&
    !capabilityPrincipals(true).some((principal) => principal === caller.kind)
  )
    return actRefusal(
      "capability.unavailable",
      `Revit command '${key}' is unavailable to this caller.`,
    );
  let boundOrigin: CapabilityActOrigin | undefined;
  try {
    const baseUrl =
      typeof ports.hostBaseUrl === "function"
        ? (boundOrigin = ports.hostBaseUrl(caller)).baseUrl
        : ports.hostBaseUrl;
    if (kind === "tool" || kind === "page") {
      const identity = request.opening;
      if (!identity)
        return actRefusal("capability.open-failed", "Open the tool again with the current host.");
      const document =
        caller.kind === "page" && caller.load
          ? caller.load.document
          : target?.kind === "document"
            ? documentKeySchema.parse(target.key)
            : null;
      if (kind === "page") {
        const page = pageSlugOf(key);
        if (
          !page ||
          !(await ports.pages({ ...scope, documentKey: document ?? undefined })).some(
            (row) => row.key === key && row.kind === kind,
          )
        )
          return actRefusal("capability.unavailable", `Page '${key}' is unavailable.`);
        const read = openerOf(
          "page",
          new URL(routeAddress("page").link({ page: oneName(page) }), baseUrl).searchParams,
        );
        if (!read.ok) return actRefusal("capability.unavailable", read.error);
        const { fields } = read.opener;
        return await ports.open({ route: "page", document, fields, identity }, request, caller);
      }
      const route = parseRouteKey(key)?.route;
      if (!route || !ports.tool(route))
        return actRefusal("capability.unavailable", `Tool '${route ?? key}' is unavailable.`);
      const { facing: _, ...initial } = input;
      const fields = z.record(z.string(), jsonValue).parse(initial);
      return await ports.open({ route, document, fields, identity }, request, caller);
    }
    let payload: Record<string, unknown> = input;
    const scriptInput = {
      ...(input.input === undefined ? {} : { input: input.input }),
      ...(input.timeoutSeconds === undefined ? {} : { timeoutSeconds: input.timeoutSeconds }),
    };
    if (!panePress && request.id && (kind === "revit" || kind === "script")) {
      const recovered = await recoverAction(
        request.id,
        kind === "revit" ? "revit.apply.command.execute" : key,
        kind === "revit"
          ? { commandId: key.slice("revit:".length) }
          : { ...scriptInput, ...(request.mode === "full" ? {} : { permissionMode: "ReadOnly" }) },
        target?.kind === "document" ? target.key : target,
        baseUrl,
        undefined,
        scope.bridgeSessionId,
      );
      if (recovered) return executionOutcome(key, recovered, recovered);
    }
    if (kind === "script") {
      const ref = parseContributionKey(key);
      if (!ref) return actRefusal("capability.not-actionable", `'${key}' is not a Do key.`);
      const source = await ports
        .script(key, scope, caller.kind === "page" ? caller.page : undefined)
        .catch((error: unknown) => {
          if (error instanceof PackageDiscoveryExceeded) return error;
          throw error;
        });
      if (source instanceof PackageDiscoveryExceeded)
        return actRefusal(source.code, source.message);
      if (!source) return actRefusal("capability.unavailable", `Script '${key}' is unavailable.`);
      if ("problem" in source) return actRefusal("capability.unavailable", source.problem);
      operation = "scripting.execute";
      payload = {
        sourcePath: ref.path,
        sourceBundle: source.sourceBundle,
        permissionMode: request.mode === "full" ? (source.mode ?? "WriteTransaction") : "ReadOnly",
        ...scriptInput,
      };
    }
    if (kind === "revit") {
      if (target?.kind !== "document")
        return actRefusal("revit.command.refused", "Choose an open Revit document.");
      const exact = scope.documentFence
        ? scope
        : await resolveDocumentScope(target.key, {
            ...scope,
            hostBaseUrl: baseUrl,
          });
      const act = documentActTargetSchema.parse({
        key: exact.documentKey,
        fence: exact.documentFence,
      });
      const receipt = await ports.postRevit(
        request.id ?? randomUUID(),
        { kind: "document", ...act, session: exact.bridgeSessionId },
        key.slice("revit:".length),
        caller,
      );
      return executionOutcome(key, receipt, receipt);
    }
    if (operation === "family.temporary.acquire" && caller.kind === "pea")
      return actRefusal(
        "capability.no-owner",
        "Temporary family acquisition has no turn-owned release.",
      );
    const context = { ...scope, hostBaseUrl: baseUrl };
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
    if (door === "call" && raw !== null && typeof raw === "object" && "ok" in raw) {
      if (raw.ok === false && "message" in raw && typeof raw.message === "string")
        return actRefusal("capability.call-refused", raw.message);
      if (raw.ok === true && "response" in raw) return executionOutcome(key, raw, raw.response);
    }
    return executionOutcome(key, raw, raw);
  } catch (error) {
    if (error instanceof Refused) return actRefusal(error.problem, error.message);
    if (
      error instanceof Error &&
      "notDispatched" in error &&
      error.notDispatched === true &&
      "refusal" in error
    ) {
      const refusal = refusalSchema.safeParse(error.refusal);
      if (refusal.success) return actRefusal(refusal.data.code, refusal.data.reason);
    }
    return actRefusal("capability.failed", error instanceof Error ? error.message : String(error));
  } finally {
    boundOrigin?.release();
  }
}
