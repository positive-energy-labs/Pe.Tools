import { z } from "zod";
import { randomUUID } from "node:crypto";
import { Effect, Option } from "effect";
import {
  actionAdmissionSchema,
  actionControls,
  actionReceiptSchema,
  canonicalRouteInput,
  capabilityActOutcomeSchema,
  capabilityPrincipals,
  documentActTargetSchema,
  documentKeySchema,
  doCapabilityKindOf,
  familyReads,
  instancesReading,
  jsonValue,
  oneName,
  openerOf,
  pageSlugOf,
  parseContributionKey,
  parseRouteKey,
  refusalSchema,
  routeAddress,
  scheduleReads,
  sdkReadingSchema,
  workHandleSchema,
  workKeySchema,
  type ActionControlKey,
  type ActionReceipt,
  type Caller,
  type Capability,
  type CapabilityActOutcome,
  type CapabilityActRequest,
  type DetachedAction,
  type DocumentActTarget,
  type DocumentKey,
  type ExecutionTarget,
  type FamilyReadKey,
  type JsonValue,
  type PlaceOpenIdentity,
  type ScheduleReadKey,
  type SdkReading,
} from "@pe/host-contracts/agent";
import { isReadEffect } from "@pe/host-contracts/contracts";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { commands, commandTarget, type SemanticActionKey } from "@pe/product-catalog/actions";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { retainedScriptIntent } from "@pe/product-catalog/client/script-intent";
import { productAdmissionPreflights } from "@pe/product-catalog/guides";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import {
  Refused,
  RequestIdentity,
  RunRegistry,
  writer,
  type ActionJournal,
  type RequestIdentityValue,
  type RevitFleet,
} from "@pe/host-core";
import { nativeDispatchDeclaration } from "@pe/host-internal/native-declaration";
import type { RouteWorkspace } from "@pe/runtime";
import type { CallRouteOwners } from "./call-route.ts";
import { PackageDiscoveryExceeded } from "./pod-index.ts";
import { resolveSessionInRoster } from "./session-inventory.ts";

const refuse = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

/** Single Page operation denylist shared across `/pages/:slug/call`, `/call`, and Host Do. */
export const isPageDeniedOperation = (key: string): boolean =>
  key === "host.shell.open" ||
  key.startsWith("aps.auth.") ||
  key.startsWith("pointers.") ||
  key.startsWith("settings.tiers.") ||
  key.startsWith("pod.member.");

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

const callerOwner = (c: Caller) => {
  const a = c.kind === "page" && c.initiator ? c.initiator : c;
  return a.kind === "pea"
    ? `pea:${a.thread}`
    : a.kind === "human"
      ? `human:${canonicalRouteInput([a.via, a.login ?? null, a.device ?? null])}`
      : `${a.kind}:${canonicalRouteInput(a)}`;
};

/** Resolve an operation's door and needs purely from linked contracts — zero catalog enrichment. */
export function resolveOperationIntent(key: string) {
  if (Object.hasOwn(commands, key)) {
    const cmd = commands[key as SemanticActionKey];
    return { door: "command" as const, needs: cmd.needs, mutates: cmd.effect === "command" };
  }
  if (Object.hasOwn(familyReads, key))
    return {
      door: "family-read" as const,
      needs: familyReads[key as FamilyReadKey].needs,
      mutates: false,
    };
  if (key === "instances.read")
    return { door: "instances-read" as const, needs: "nothing", mutates: false };
  if (Object.hasOwn(scheduleReads, key))
    return {
      door: "schedule-read" as const,
      needs: scheduleReads[key as ScheduleReadKey].needs,
      mutates: false,
    };
  if (key === "op.cancel") return { door: "cancel" as const, needs: "nothing", mutates: false };
  const row = tsOnlyOperationCatalog.find((r) => r.key === key) ?? nativeDispatchDeclaration(key);
  if (!row) return undefined;
  const mutates = !isReadEffect(row.effect);
  const needs = !isTsOnlyOperationKey(key) && row.needs === "nothing" ? "session" : row.needs;
  return { door: mutates ? ("command" as const) : ("call" as const), needs, mutates };
}

const capabilityScope = (target: CapabilityActRequest["target"]): HostSessionScope =>
  target?.kind === "document"
    ? {
        documentKey: target.key,
        bridgeSessionId: target.session,
        documentFence: "fence" in target ? target.fence : undefined,
      }
    : target?.kind === "session"
      ? { bridgeSessionId: target.session }
      : target?.kind === "sdk-session"
        ? { session: target.selection }
        : {};

type ScriptSource = { mode?: import("@pe/host-contracts/agent").ScriptMode; sourceBundle: unknown };

function executionOutcome(key: string, raw: unknown, immediate: unknown): CapabilityActOutcome {
  if (raw && typeof raw === "object" && "state" in raw && raw.state === "detached")
    return actRefusal(
      "capability.pending",
      `The result is still unconfirmed. Recover the original action ${"id" in raw ? raw.id : ""}.`,
      "id" in raw && typeof raw.id === "string" ? raw.id : undefined,
    );
  const receipt = actionReceiptSchema.safeParse(raw).data;
  if (!key.startsWith("revit:"))
    return capabilityActOutcomeSchema.parse({
      kind: "executed",
      result: receipt
        ? { kind: "receipt", receipt }
        : { kind: "immediate", data: immediate ?? null },
    });
  const commandId = key.slice("revit:".length);
  const failure =
    receipt?.state === "incomplete" ? receipt.steps.findLast((s) => s.state === "failed") : receipt;
  if (failure?.state === "failed") {
    const bad = failure.issues?.find(
      (i) => i.instancePath === "$.commandId" && i.code === "RibbonCommandUnavailable",
    );
    return bad
      ? actRefusal("revit.command.unavailable", bad.message)
      : actRefusal("revit.command.refused", failure.error);
  }
  const result = receipt?.state === "succeeded" ? receipt.result : undefined;
  return result &&
    typeof result === "object" &&
    "commandId" in result &&
    result.commandId === commandId
    ? { kind: "posted", commandId }
    : actRefusal(
        "capability.post-unconfirmed",
        receipt
          ? `Revit has not confirmed the post. Recover ${receipt.id} before retrying.`
          : "Revit has not confirmed the post.",
        receipt?.id,
      );
}

export type CapabilityActOptions = {
  readonly sentAt?: string;
  readonly timeoutMs?: number;
  readonly onResolvedTarget?: (target: ExecutionTarget) => void;
};

export type CapabilityActPorts = {
  readonly run: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
  readonly owners: CallRouteOwners;
  readonly fleet: RevitFleet["Service"];
  readonly journal: ActionJournal["Service"];
  readonly runs: RunRegistry["Service"];
  readonly workspace: RouteWorkspace;
  readonly readInstances: (input: SdkReading) => Effect.Effect<unknown, unknown>;
  readonly pages: (scope: HostSessionScope) => Promise<readonly Capability[]>;
  readonly script: (
    key: string,
    scope: HostSessionScope,
    page?: string,
  ) => Promise<ScriptSource | { problem: string } | undefined>;
  readonly tool: (route: string) => { address: string } | undefined;
  readonly open: (
    destination: {
      route: string;
      document: DocumentKey | null;
      fields: Record<string, JsonValue>;
      identity: PlaceOpenIdentity;
    },
    request: CapabilityActRequest,
    caller: Caller,
  ) => Promise<CapabilityActOutcome>;
};

const waitBudgetMs = (op: string, input: Record<string, unknown>, override?: number) =>
  override ??
  (op === "scripting.execute"
    ? ((typeof input.timeoutSeconds === "number" ? input.timeoutSeconds : 600) + 90) * 1000
    : 30_000);

export async function actCapability(
  request: CapabilityActRequest,
  identity: RequestIdentityValue,
  ports: CapabilityActPorts,
  options?: CapabilityActOptions,
): Promise<CapabilityActOutcome> {
  const { run, owners, fleet, journal, runs, workspace } = ports;
  const { caller } = identity;
  const { key, target, input = {} } = request;
  const kind = doCapabilityKindOf(key);
  const scope = capabilityScope(target);
  if (!kind) return actRefusal("capability.not-actionable", `'${key}' is not a Do key.`);
  let operation = key.slice(3);
  if (
    kind === "op" &&
    !Object.hasOwn(commands, operation) &&
    linkedCatalog().entries.get(operation)?.internal
  )
    return actRefusal(
      "capability.not-actionable",
      `Command '(none)' does not declare Internal leaf '${operation}'`,
    );
  if (kind === "revit" && !capabilityPrincipals(true).some((p) => p === caller.kind))
    return actRefusal(
      "capability.unavailable",
      `Revit command '${key}' is unavailable to this caller.`,
    );
  if (kind === "op" && caller.kind === "page" && isPageDeniedOperation(operation))
    return actRefusal(
      "grant.context-cannot-hold",
      `Refused at capabilities.act: a Page cannot invoke '${operation}'.`,
    );

  const wait = (id: string, ms: number): Promise<ActionReceipt | DetachedAction> =>
    run(
      journal.wait(id).pipe(
        Effect.timeoutOption(Math.max(1, ms)),
        Effect.map((s) =>
          Option.isSome(s)
            ? s.value
            : { state: "detached" as const, id, key: "", acceptance: "admitted" as const },
        ),
      ),
    );

  const resolveDoc = async (
    needs?: string,
  ): Promise<DocumentActTarget & { readonly session?: string }> => {
    if (target?.kind !== "document")
      throw refuse("target.missing", 409, "Target choose: missing. Pass documentKey from pe_find.");
    if ("fence" in target && target.fence)
      return {
        ...documentActTargetSchema.parse({ key: target.key, fence: target.fence }),
        ...(target.session && { session: target.session }),
      };
    const roster = await run(fleet.roster);
    const matches = roster.documents.filter(
      (d) => d.act.key === target.key && (!target.session || d.sessionId === target.session),
    );
    if (matches.length !== 1)
      throw refuse(
        matches.length > 1 ? "target.ambiguous" : "target.closed",
        409,
        `Document key '${target.key}' is ${matches.length > 1 ? "ambiguous" : "closed"}.`,
      );
    const doc = matches[0]!;
    if (
      (needs === "project-document" && doc.isFamilyDocument === true) ||
      (needs === "family-document" && doc.isFamilyDocument === false)
    )
      throw refuse("target.wrong-document-kind", 409, "Target choose: wrong-document-kind");
    return { key: doc.act.key, fence: doc.act.fence, session: doc.sessionId };
  };

  try {
    if (kind === "tool" || kind === "page") {
      if (!request.opening)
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
            (r) => r.key === key && r.kind === kind,
          )
        )
          return actRefusal("capability.unavailable", `Page '${key}' is unavailable.`);
        const link = routeAddress("page").link({ page: oneName(page) });
        const read = openerOf(
          "page",
          new URLSearchParams(link.includes("?") ? link.slice(link.indexOf("?") + 1) : ""),
        );
        return read.ok
          ? await ports.open(
              { route: "page", document, fields: read.opener.fields, identity: request.opening },
              request,
              caller,
            )
          : actRefusal("capability.unavailable", read.error);
      }
      const route = parseRouteKey(key)?.route;
      if (!route || !ports.tool(route))
        return actRefusal("capability.unavailable", `Tool '${route ?? key}' is unavailable.`);
      const { facing: _, ...initial } = input;
      return await ports.open(
        {
          route,
          document,
          fields: z.record(z.string(), jsonValue).parse(initial),
          identity: request.opening,
        },
        request,
        caller,
      );
    }

    if (kind === "op" && Object.hasOwn(actionControls, operation)) {
      const controlKey = operation as ActionControlKey;
      const receipt = await run(
        Effect.gen(function* () {
          const { id } = actionControls[controlKey].input.parse(input);
          const [visible] = yield* journal
            .read({ id })
            .pipe(Effect.provideService(RequestIdentity, identity));
          if (!visible)
            return yield* refuse("action.unknown", 404, `Action '${id}' has no admitted receipt`);
          if (controlKey === "action.read") return visible;
          return (yield* journal.cancel(
            id,
            yield* writer(identity).pipe(Effect.provideService(RunRegistry, runs)),
          )).receipt;
        }),
      );
      return executionOutcome(key, receipt, receipt);
    }

    const cmd =
      kind === "op" && Object.hasOwn(commands, operation)
        ? commands[operation as SemanticActionKey]
        : undefined;
    let payload: Record<string, unknown> = input;
    if (cmd) {
      if (
        cmd.needs !== "nothing" &&
        cmd.needs !== "session" &&
        !documentKeySchema.safeParse(scope.documentKey).success
      )
        throw refuse(
          "target.missing",
          409,
          "Target choose: missing. Pass documentKey from pe_find.",
        );
      payload = cmd.input.parse(input) as Record<string, unknown>;
    }
    const scriptInput = {
      ...(input.input !== undefined && { input: input.input }),
      ...(input.timeoutSeconds !== undefined && { timeoutSeconds: input.timeoutSeconds }),
    };

    // Caller-authorized recovery by original action ID runs BEFORE target resolution, preflight, and script lookup.
    if (request.id) {
      const [row] = await run(
        journal.read({ id: request.id }).pipe(Effect.provideService(RequestIdentity, identity)),
      );
      if (row) {
        if (callerOwner(row.caller) !== callerOwner(caller))
          throw refuse("context.foreign-caller", 403, "Original command belongs to another caller");
        const baseKey =
          kind === "revit" ? "revit.apply.command.execute" : kind === "script" ? key : operation;
        const baseInput =
          kind === "revit"
            ? { commandId: key.slice("revit:".length) }
            : kind === "script"
              ? {
                  ...scriptInput,
                  ...(request.mode === "full" ? {} : { permissionMode: "ReadOnly" }),
                }
              : payload;
        const script = retainedScriptIntent(baseKey, baseInput, row.input);
        const matchKey = script?.key ?? baseKey;
        const matchInput = script?.input ?? baseInput;
        if (target === undefined && row.target.kind === "document")
          throw refuse(
            "target.missing",
            409,
            "Target choose: missing. Pass the original documentKey to recover this action.",
          );
        const targetOk =
          target === undefined ||
          (target.kind === "document"
            ? row.target.kind === "document" &&
              row.target.key === target.key &&
              (!target.session || row.target.session === target.session)
            : canonicalRouteInput(target) === canonicalRouteInput(row.target));
        if (
          !targetOk ||
          row.key !== matchKey ||
          canonicalRouteInput(row.input) !== canonicalRouteInput(matchInput)
        )
          throw refuse(
            "action.id-reused",
            409,
            `Action '${request.id}' already holds a different intent or target`,
          );
        const settled =
          row.state === "running"
            ? await wait(request.id, waitBudgetMs(matchKey, matchInput, options?.timeoutMs))
            : row;
        return executionOutcome(key, settled, settled);
      }
    }

    if (kind === "script") {
      const ref = parseContributionKey(key);
      if (!ref) return actRefusal("capability.not-actionable", `'${key}' is not a Do key.`);
      const source = await ports
        .script(key, scope, caller.kind === "page" ? caller.page : undefined)
        .catch((e: unknown) => {
          if (e instanceof PackageDiscoveryExceeded) return e;
          throw e;
        });
      if (source instanceof PackageDiscoveryExceeded)
        return actRefusal(source.code, source.message);
      if (!source || "problem" in source)
        return actRefusal(
          "capability.unavailable",
          source ? source.problem : `Script '${key}' is unavailable.`,
        );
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
      operation = "revit.apply.command.execute";
      payload = { commandId: key.slice("revit:".length) };
    }

    if (operation === "family.temporary.acquire" && caller.kind === "pea")
      return actRefusal(
        "capability.no-owner",
        "Temporary family acquisition has no turn-owned release.",
      );

    const intent = resolveOperationIntent(operation);
    if (!intent)
      return actRefusal(
        "operation.unavailable",
        `Operation '${operation}' is unavailable in the linked catalog.`,
      );

    const needsDoc = intent.needs !== "nothing" && intent.needs !== "session";
    const resolvedDoc = needsDoc ? await resolveDoc(intent.needs) : undefined;

    if (intent.door !== "command") {
      let data: unknown;
      if (intent.door === "cancel")
        data = await run(
          owners.cancelNativeOp(
            z.object({ requestId: z.string().min(1) }).parse(payload).requestId,
            identity,
          ),
        );
      else if (intent.door === "schedule-read")
        data = await run(owners.readSchedule(operation, payload, resolvedDoc));
      else if (intent.door === "family-read") {
        const { scope: rawScope, ...value } = payload;
        data = await run(
          owners.readFamily(operation, value, workKeySchema.parse(rawScope), resolvedDoc),
        );
      } else if (intent.door === "instances-read")
        data = await run(
          ports.readInstances(
            sdkReadingSchema.parse({ kind: "sdk", ...instancesReading.input.parse(payload) }),
          ),
        );
      else {
        const answer = await run(
          owners.callRead({
            key: operation,
            request: Object.keys(payload).length ? payload : undefined,
            scope,
            named: resolvedDoc ? { kind: "document", ...resolvedDoc } : target,
            identity,
          }),
        );
        if (answer.target) options?.onResolvedTarget?.(answer.target);
        data = answer.value;
      }
      return executionOutcome(key, data, data);
    }

    const asked = operation === "sheet.plan" ? workHandleSchema.safeParse(payload.work) : null;
    if (asked?.success) {
      const readWork = async (wk: typeof asked.data.key) => {
        const view = await workspace.view(wk, wk.route);
        if (!view) throw Error(`Read route:${wk.route} Work before preview (404)`);
        return { doc: view.doc, handle: workHandleSchema.parse(view.handle) };
      };
      for (const preflight of productAdmissionPreflights)
        if (preflight.routes.includes(asked.data.key.route))
          await preflight.run(payload, asked.data, readWork);
    }

    const resolveSession = async (): Promise<ExecutionTarget> => {
      if (target?.kind === "session") return target;
      if (target?.kind === "sdk-session")
        return {
          kind: "session",
          session: (
            await run(
              Effect.flatMap(fleet.roster, (r) =>
                resolveSessionInRoster(r, { session: target.selection }),
              ),
            )
          ).sessionId,
        };
      throw refuse("session-required", 409, `'${operation}' requires an exact Revit session`);
    };

    const held = resolvedDoc ? ({ kind: "document", ...resolvedDoc } as const) : undefined;
    const admissionTarget: ExecutionTarget = cmd
      ? !held &&
        cmd.needs === "session" &&
        !("target" in cmd && cmd.target) &&
        (target?.kind === "session" || target?.kind === "sdk-session")
        ? await resolveSession()
        : commandTarget(
            operation,
            payload,
            held ? { session: held.session, target: held } : undefined,
          )
      : isTsOnlyOperationKey(operation)
        ? { kind: "host" }
        : !needsDoc
          ? await resolveSession()
          : { kind: "document", ...resolvedDoc! };

    if (admissionTarget.kind === "document" && !("fence" in admissionTarget))
      throw refuse(
        "target.missing-fence",
        409,
        `'${operation}' acts on a document and needs its open fence`,
      );

    const admitted = await run(
      owners.executeCommand(
        actionAdmissionSchema.parse({
          id: request.id ?? randomUUID(),
          key: operation,
          target: admissionTarget,
          input: payload,
        }),
        identity,
        {
          wait: false,
          ...(options?.sentAt !== undefined && { resent: true, sentAt: options.sentAt }),
        },
      ),
    );
    const settled =
      admitted.state === "running"
        ? await wait(admitted.id, waitBudgetMs(operation, payload, options?.timeoutMs))
        : admitted;
    return executionOutcome(key, settled, settled);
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
  }
}
