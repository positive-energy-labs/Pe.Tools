import { z } from "zod";
import { randomUUID } from "node:crypto";
import { Effect, Option } from "effect";
import {
  actionAdmissionSchema,
  actionControls,
  actionReceiptSchema,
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
  type DocumentActTarget,
  type DocumentKey,
  type ExecutionTarget,
  type FamilyReadKey,
  type JsonValue,
  type PlaceOpenIdentity,
  type ScheduleReadKey,
  type ScriptMode,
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
const PAGE_DENIED_PREFIXES = ["aps.auth.", "pointers.", "settings.tiers.", "pod.member."];

/** Single Page operation denylist shared across `/pages/:slug/call`, `/call`, and Host Do. */
export const isPageDeniedOperation = (key: string): boolean =>
  key === "host.shell.open" || PAGE_DENIED_PREFIXES.some((p) => key.startsWith(p));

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

/** Resolve an operation's door and needs purely from linked contracts — zero catalog enrichment. */
export function resolveOperationIntent(key: string) {
  if (Object.hasOwn(commands, key)) {
    const { needs, effect } = commands[key as SemanticActionKey];
    return { door: "command" as const, needs, mutates: effect === "command" };
  }
  if (Object.hasOwn(familyReads, key))
    return {
      door: "family-read" as const,
      needs: familyReads[key as FamilyReadKey].needs,
      mutates: false,
    };
  if (Object.hasOwn(scheduleReads, key))
    return {
      door: "schedule-read" as const,
      needs: scheduleReads[key as ScheduleReadKey].needs,
      mutates: false,
    };
  if (key === "instances.read" || key === "op.cancel")
    return {
      door: key === "op.cancel" ? ("cancel" as const) : ("instances-read" as const),
      needs: "nothing",
      mutates: false,
    };
  const row = tsOnlyOperationCatalog.find((r) => r.key === key) ?? nativeDispatchDeclaration(key);
  if (!row) return undefined;
  const mutates = !isReadEffect(row.effect);
  return {
    door: mutates ? ("command" as const) : ("call" as const),
    needs: !isTsOnlyOperationKey(key) && row.needs === "nothing" ? "session" : row.needs,
    mutates,
  };
}

const capabilityScope = (t: CapabilityActRequest["target"]): HostSessionScope =>
  t?.kind === "document"
    ? {
        documentKey: t.key,
        bridgeSessionId: t.session,
        documentFence: "fence" in t ? t.fence : undefined,
      }
    : t?.kind === "session"
      ? { bridgeSessionId: t.session }
      : t?.kind === "sdk-session"
        ? { session: t.selection }
        : {};

function executionOutcome(key: string, raw: unknown): CapabilityActOutcome {
  if (raw && typeof raw === "object" && "state" in raw && raw.state === "detached") {
    const id = "id" in raw && typeof raw.id === "string" ? raw.id : undefined;
    return actRefusal("capability.pending", `Result unconfirmed. Recover ${id ?? ""}.`, id);
  }
  const receipt = actionReceiptSchema.safeParse(raw).data;
  if (!key.startsWith("revit:"))
    return capabilityActOutcomeSchema.parse({
      kind: "executed",
      result: receipt ? { kind: "receipt", receipt } : { kind: "immediate", data: raw ?? null },
    });
  const commandId = key.slice(6);
  const fail =
    receipt?.state === "incomplete" ? receipt.steps.findLast((s) => s.state === "failed") : receipt;
  if (fail?.state === "failed") {
    const bad = fail.issues?.find(
      (i) => i.instancePath === "$.commandId" && i.code === "RibbonCommandUnavailable",
    );
    return actRefusal(
      bad ? "revit.command.unavailable" : "revit.command.refused",
      bad?.message ?? fail.error,
    );
  }
  const res = receipt?.state === "succeeded" ? receipt.result : undefined;
  return res && typeof res === "object" && "commandId" in res && res.commandId === commandId
    ? { kind: "posted", commandId }
    : actRefusal(
        "capability.post-unconfirmed",
        `Revit has not confirmed post${receipt ? ` (${receipt.id})` : ""}.`,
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
  ) => Promise<{ mode?: ScriptMode; sourceBundle: unknown } | { problem: string } | undefined>;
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

  const settle = (row: ActionReceipt) =>
    row.state !== "running"
      ? row
      : run(
          journal.wait(row.id).pipe(
            Effect.timeoutOption(Math.max(1, waitBudgetMs(row.key, row.input, options?.timeoutMs))),
            Effect.map((s) =>
              Option.isSome(s) ? s.value : { state: "detached" as const, id: row.id },
            ),
          ),
        );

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
      let route: string;
      let fields: Record<string, JsonValue>;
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
        if (!read.ok) return actRefusal("capability.unavailable", read.error);
        route = "page";
        fields = read.opener.fields;
      } else {
        const parsed = parseRouteKey(key)?.route;
        if (!parsed || !ports.tool(parsed))
          return actRefusal("capability.unavailable", `Tool '${parsed ?? key}' is unavailable.`);
        const { facing: _, ...initial } = input;
        route = parsed;
        fields = z.record(z.string(), jsonValue).parse(initial);
      }
      return await ports.open(
        { route, document, fields, identity: request.opening },
        request,
        caller,
      );
    }

    if (kind === "op" && Object.hasOwn(actionControls, operation)) {
      const ck = operation as ActionControlKey;
      const { id } = actionControls[ck].input.parse(input);
      const receipt = await run(
        Effect.gen(function* () {
          const [v] = yield* journal
            .read({ id })
            .pipe(Effect.provideService(RequestIdentity, identity));
          if (!v)
            return yield* refuse("action.unknown", 404, `Action '${id}' has no admitted receipt`);
          return ck === "action.read"
            ? v
            : (yield* journal.cancel(
                id,
                yield* writer(identity).pipe(Effect.provideService(RunRegistry, runs)),
              )).receipt;
        }),
      );
      return executionOutcome(key, receipt);
    }

    const cmd =
      kind === "op" && Object.hasOwn(commands, operation)
        ? commands[operation as SemanticActionKey]
        : undefined;
    const scriptInput = {
      ...(input.input !== undefined && { input: input.input }),
      ...(input.timeoutSeconds !== undefined && { timeoutSeconds: input.timeoutSeconds }),
    };

    // Journal-owned early recovery runs BEFORE target/input validation, preflight, and script lookup.
    if (request.id) {
      const parsedCmd = cmd?.input.safeParse(input);
      const row = await run(
        journal
          .recover({
            id: request.id,
            key:
              kind === "revit"
                ? "revit.apply.command.execute"
                : kind === "script"
                  ? key
                  : operation,
            input:
              kind === "revit"
                ? { commandId: key.slice(6) }
                : kind === "script"
                  ? {
                      ...scriptInput,
                      ...(request.mode === "full" ? {} : { permissionMode: "ReadOnly" }),
                    }
                  : ((parsedCmd?.success ? parsedCmd.data : input) as Record<string, unknown>),
            target,
            ...(options?.sentAt !== undefined && { resent: true, sentAt: options.sentAt }),
            resolveScript: retainedScriptIntent,
          })
          .pipe(Effect.provideService(RequestIdentity, identity)),
      );
      if (row) return executionOutcome(key, await settle(row));
    }

    let payload: Record<string, unknown> = cmd
      ? (cmd.input.parse(input) as Record<string, unknown>)
      : input;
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
          source?.problem ?? `Script '${key}' is unavailable.`,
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
      payload = { commandId: key.slice(6) };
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
    let resolvedDoc: (DocumentActTarget & { readonly session?: string }) | undefined;
    if (needsDoc) {
      if (target?.kind !== "document")
        throw refuse(
          "target.missing",
          409,
          "Target choose: missing. Pass documentKey from pe_find.",
        );
      if ("fence" in target && target.fence) {
        resolvedDoc = {
          ...documentActTargetSchema.parse({ key: target.key, fence: target.fence }),
          ...(target.session && { session: target.session }),
        };
      } else {
        const matches = (await run(fleet.roster)).documents.filter(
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
          (intent.needs === "project-document" && doc.isFamilyDocument === true) ||
          (intent.needs === "family-document" && doc.isFamilyDocument === false)
        )
          throw refuse("target.wrong-document-kind", 409, "Target choose: wrong-document-kind");
        resolvedDoc = { key: doc.act.key, fence: doc.act.fence, session: doc.sessionId };
      }
    }

    const docTarget = resolvedDoc ? ({ kind: "document", ...resolvedDoc } as const) : undefined;
    if (intent.door !== "command") {
      let data: unknown;
      if (intent.door === "cancel") {
        const { requestId } = z.object({ requestId: z.string().min(1) }).parse(payload);
        data = await run(owners.cancelNativeOp(requestId, identity));
      } else if (intent.door === "schedule-read") {
        data = await run(owners.readSchedule(operation, payload, resolvedDoc));
      } else if (intent.door === "family-read") {
        const { scope: rawScope, ...value } = payload;
        data = await run(
          owners.readFamily(operation, value, workKeySchema.parse(rawScope), resolvedDoc),
        );
      } else if (intent.door === "instances-read") {
        const req = sdkReadingSchema.parse({
          kind: "sdk",
          ...instancesReading.input.parse(payload),
        });
        data = await run(ports.readInstances(req));
      } else {
        const answer = await run(
          owners.callRead({
            key: operation,
            request: Object.keys(payload).length ? payload : undefined,
            scope,
            named: docTarget ?? target,
            identity,
          }),
        );
        if (answer.target) options?.onResolvedTarget?.(answer.target);
        data = answer.value;
      }
      return executionOutcome(key, data);
    }

    const asked = operation === "sheet.plan" ? workHandleSchema.safeParse(payload.work) : null;
    if (asked?.success)
      for (const p of productAdmissionPreflights)
        if (p.routes.includes(asked.data.key.route))
          await p.run(payload, asked.data, async (wk) => {
            const view = await workspace.view(wk, wk.route);
            if (!view) throw Error(`Read route:${wk.route} Work before preview (404)`);
            return { doc: view.doc, handle: workHandleSchema.parse(view.handle) };
          });

    const resolveSession = async (): Promise<ExecutionTarget> => {
      if (target?.kind === "session") return target;
      if (target?.kind === "sdk-session") {
        const match = await run(
          Effect.flatMap(fleet.roster, (r) =>
            resolveSessionInRoster(r, { session: target.selection }),
          ),
        );
        return { kind: "session", session: match.sessionId };
      }
      throw refuse("session-required", 409, `'${operation}' requires an exact Revit session`);
    };
    const admissionTarget: ExecutionTarget = cmd
      ? !docTarget &&
        cmd.needs === "session" &&
        !("target" in cmd && cmd.target) &&
        (target?.kind === "session" || target?.kind === "sdk-session")
        ? await resolveSession()
        : commandTarget(
            operation,
            payload,
            docTarget ? { session: docTarget.session, target: docTarget } : undefined,
          )
      : isTsOnlyOperationKey(operation)
        ? { kind: "host" }
        : (docTarget ?? (await resolveSession()));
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
          ...(target?.kind === "sdk-session" && { requestedTarget: target }),
        },
      ),
    );
    return executionOutcome(key, await settle(admitted));
  } catch (error) {
    if (error instanceof Refused) return actRefusal(error.problem, error.message);
    const refusal =
      error instanceof Error && (error as { notDispatched?: unknown }).notDispatched === true
        ? refusalSchema.safeParse((error as { refusal?: unknown }).refusal).data
        : undefined;
    if (refusal) return actRefusal(refusal.code, refusal.reason);
    return actRefusal("capability.failed", error instanceof Error ? error.message : String(error));
  }
}
