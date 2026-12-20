import {
  actionAdmissionSchema,
  actionControls,
  actionReceiptSchema,
  canonicalRouteInput,
  capabilityActOutcomeSchema,
  capabilityPrincipals,
  doCapabilityKindOf,
  documentActTargetSchema,
  documentKeySchema,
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
  type JsonValue,
} from "@pe/host-contracts/agent";
import { Effect, Option } from "effect";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SdkReading } from "./pe-services.ts";
import type { ScriptMode } from "./pod-index.ts";
import type { PlaceOpenIdentity } from "./shell-state.ts";

import { isReadEffect } from "@pe/host-contracts/contracts";
import {
  hostOwnedNativeMessage,
  isHostOwnedNative,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";
import {
  Refused,
  RequestIdentity,
  RunRegistry,
  sha256Hex,
  writer,
  type ActionJournal,
  type RequestIdentityValue,
  type RevitFleet,
  type Sha256,
} from "@pe/host-core";
import { nativeDispatchDeclaration } from "@pe/host-internal/native-declaration";
import { commands, commandTarget, type SemanticActionKey } from "@pe/product-catalog/actions";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { retainedScriptIntent } from "@pe/product-catalog/client/script-intent";
import { productAdmissionPreflights } from "@pe/product-catalog/guides";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import type { RouteWorkspace } from "@pe/runtime";
import type { CallRouteOwners } from "./call-route.ts";
import { PackageDiscoveryExceeded } from "./pod-index.ts";
import { resolveSessionInRoster } from "./session-inventory.ts";

const refuse = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
/**
 * The one operation a Page may not run, at `/call` and at Host Do: the Autodesk access token (owner,
 * 2026-12-20). No other operation is withheld from a Page by name. This is a refusal at the Host's
 * doors, not a sandbox: a Page that starts a local process (a Revit script, or `host.shell.open` on a
 * file it wrote) acts as the machine's user, as ADR 0017 rule 1 and ADR 0062 rule 7 accept.
 */
export const pageMayNotRun = (key: string): boolean => key === "aps.auth.token";

export const actRefusal = (
  code: string,
  reason: string,
  actionId?: string,
): CapabilityActOutcome => ({
  kind: "refused",
  refused: true,
  code,
  reason,
  ...(actionId && z.uuid().safeParse(actionId).success ? { actionId } : {}),
});

const canonicalDoTarget = (t: CapabilityActRequest["target"]): unknown =>
  !t || t.kind === "host"
    ? { kind: "host" }
    : t.kind === "document"
      ? { kind: "document", key: t.key, ...(t.session && { session: t.session }) }
      : t;

const doRequestIntentSha = (request: CapabilityActRequest): Sha256 =>
  sha256Hex(
    canonicalRouteInput({
      do: 1,
      key: request.key,
      mode:
        doCapabilityKindOf(request.key) === "script"
          ? (request.mode ?? "safe")
          : (request.mode ?? null),
      target: canonicalDoTarget(request.target),
      input: request.input ?? {},
    }),
  );

/** Resolve an operation's door and needs purely from linked contracts — zero catalog enrichment. */
export function resolveOperationIntent(key: string) {
  if (Object.hasOwn(commands, key))
    return {
      door: "command" as const,
      needs: commands[key as SemanticActionKey].needs,
      mutates: commands[key as SemanticActionKey].effect === "command",
    };
  if (Object.hasOwn(familyReads, key))
    return {
      door: "family-read" as const,
      needs: familyReads[key as keyof typeof familyReads].needs,
      mutates: false,
    };
  if (Object.hasOwn(scheduleReads, key))
    return {
      door: "schedule-read" as const,
      needs: scheduleReads[key as keyof typeof scheduleReads].needs,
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

const matchesLegacyRow = (
  stored: ActionReceipt,
  request: CapabilityActRequest,
  kind: string,
  operation: string,
  wantInput: Record<string, unknown>,
  scriptInput: Record<string, unknown>,
): boolean => {
  const { key, target, mode, input = {} } = request;
  const b = stored.target.kind === "unavailable-original" ? stored.target.original : stored.target;
  const okT =
    !target || target.kind === "host"
      ? b.kind === "host"
      : target.kind === "document"
        ? b.kind === "document" &&
          b.key === target.key &&
          (!target.session || b.session === target.session)
        : canonicalRouteInput(target) === canonicalRouteInput(b);
  if (!okT) return false;
  if (kind === "revit")
    return stored.key === "revit.apply.command.execute" && stored.input.commandId === key.slice(6);
  if (kind === "script") {
    try {
      const r = retainedScriptIntent(
        key,
        { ...scriptInput, ...(mode === "full" ? {} : { permissionMode: "ReadOnly" }) },
        stored.input,
      );
      return (
        Boolean(r) &&
        stored.key === r!.key &&
        canonicalRouteInput(stored.input) === canonicalRouteInput(r!.input) &&
        !(mode === "full" && stored.input.permissionMode === "ReadOnly") &&
        (!("input" in stored.input) || input.input !== undefined) &&
        (!("timeoutSeconds" in stored.input) || input.timeoutSeconds !== undefined)
      );
    } catch {
      return false;
    }
  }
  return (
    stored.key === operation && canonicalRouteInput(stored.input) === canonicalRouteInput(wantInput)
  );
};

type CapabilityActOptions = {
  readonly actionId?: string;
  readonly sentAt?: string;
  readonly timeoutMs?: number;
  readonly onResolvedTarget?: (target: ExecutionTarget) => void;
  readonly onNotDispatched?: () => void;
};
const AMBIGUOUS_REFUSALS = new Set(
  "capability.pending capability.post-unconfirmed journal.discarded journal.future-send journal.storage host.inproc-unavailable action.id-reused context.foreign-caller capability.failed".split(
    " ",
  ),
);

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

const asWriter = (identity: RequestIdentityValue, runs: RunRegistry["Service"]) =>
  writer(identity).pipe(Effect.provideService(RunRegistry, runs));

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
  const refuseUnsent = (code: string, reason: string, actionId?: string) => {
    if (!AMBIGUOUS_REFUSALS.has(code)) options?.onNotDispatched?.();
    return actRefusal(code, reason, actionId);
  };
  if (!kind) return refuseUnsent("capability.not-actionable", `'${key}' is not a Do key.`);
  let operation = key.slice(3);
  if (kind === "op" && isHostOwnedNative(operation))
    return refuseUnsent("native.host-owned", hostOwnedNativeMessage(operation));
  if (
    kind === "op" &&
    !Object.hasOwn(commands, operation) &&
    linkedCatalog().entries.get(operation)?.internal
  )
    return refuseUnsent(
      "capability.not-actionable",
      `Command '(none)' does not declare Internal leaf '${operation}'`,
    );
  if (kind === "revit" && !capabilityPrincipals(true).some((p) => p === caller.kind))
    return refuseUnsent(
      "capability.unavailable",
      `Revit command '${key}' is unavailable to this caller.`,
    );
  if (kind === "op" && caller.kind === "page" && pageMayNotRun(operation))
    return refuseUnsent(
      "grant.context-cannot-hold",
      `Refused at capabilities.act: a Page cannot obtain the Autodesk token ('${operation}').`,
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
      await run(asWriter(identity, runs));
      if (!request.opening)
        return refuseUnsent("capability.open-failed", "Open the tool again with the current host.");
      const document =
        caller.kind === "page" && caller.load
          ? caller.load.document
          : target?.kind === "document"
            ? documentKeySchema.parse(target.key)
            : null;
      if (kind === "page") {
        const page = pageSlugOf(key);
        const rows = page
          ? await ports.pages({ ...scope, documentKey: document ?? undefined })
          : [];
        if (!page || !rows.some((r) => r.key === key && r.kind === kind))
          return refuseUnsent("capability.unavailable", `Page '${key}' is unavailable.`);
        const link = routeAddress("page").link({ page: oneName(page) });
        const read = openerOf("page", new URLSearchParams(link.split("?")[1] ?? ""));
        if (!read.ok) return refuseUnsent("capability.unavailable", read.error);
        return ports.open(
          { route: "page", document, fields: read.opener.fields, identity: request.opening },
          request,
          caller,
        );
      }
      const route = parseRouteKey(key)?.route;
      if (!route || !ports.tool(route))
        return refuseUnsent("capability.unavailable", `Tool '${route ?? key}' is unavailable.`);
      const { facing: _, ...initial } = input;
      return ports.open(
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
            : (yield* journal.cancel(id, yield* asWriter(identity, runs))).receipt;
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
    const explicitActionId = options?.actionId ?? request.id;
    const intentSha = doRequestIntentSha(request);
    const preIntent = kind === "op" ? resolveOperationIntent(operation) : undefined;
    const isCommandLike =
      kind === "script" || kind === "revit" || !preIntent || preIntent.door === "command";

    // Journal-owned early recovery runs BEFORE writer(identity), target/input validation, preflight, and script expansion.
    if (explicitActionId && (isCommandLike || options?.sentAt !== undefined)) {
      const parsedCmd = cmd?.input.safeParse(input);
      const wantInput = (parsedCmd?.success ? parsedCmd.data : input) as Record<string, unknown>;
      const row = await run(
        journal.recover(explicitActionId, intentSha, caller, {
          ...(options?.sentAt !== undefined && { resent: true, sentAt: options.sentAt }),
          matchesLegacy: (stored) =>
            matchesLegacyRow(stored, request, kind, operation, wantInput, scriptInput),
        }),
      );
      if (row) return executionOutcome(key, await settle(row));
    }

    if (isCommandLike) await run(asWriter(identity, runs));

    let payload: Record<string, unknown> = cmd
      ? (cmd.input.parse(input) as Record<string, unknown>)
      : input;
    if (kind === "script") {
      const ref = parseContributionKey(key);
      if (!ref) return refuseUnsent("capability.not-actionable", `'${key}' is not a Do key.`);
      const source = await ports
        .script(key, scope, caller.kind === "page" ? caller.page : undefined)
        .catch((e: unknown) => {
          if (e instanceof PackageDiscoveryExceeded) return e;
          throw e;
        });
      if (source instanceof PackageDiscoveryExceeded)
        return refuseUnsent(source.code, source.message);
      if (!source || "problem" in source)
        return refuseUnsent(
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
        return refuseUnsent("revit.command.refused", "Choose an open Revit document.");
      operation = "revit.apply.command.execute";
      payload = { commandId: key.slice(6) };
    }
    if (operation === "family.temporary.acquire" && caller.kind === "pea")
      return refuseUnsent(
        "capability.no-owner",
        "Temporary family acquisition has no turn-owned release.",
      );

    const intent = kind === "op" ? preIntent : resolveOperationIntent(operation);
    if (!intent)
      return refuseUnsent(
        "operation.unavailable",
        `Operation '${operation}' is unavailable in the linked catalog.`,
      );

    let resolvedDoc: (DocumentActTarget & { readonly session?: string }) | undefined;
    if (intent.needs !== "nothing" && intent.needs !== "session") {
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
      if (intent.door === "call") {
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
        return executionOutcome(key, answer.value);
      }
      const { scope: rawScope, ...familyValue } = payload;
      const eff =
        intent.door === "cancel"
          ? owners.cancelNativeOp(
              z.object({ requestId: z.string().min(1) }).parse(payload).requestId,
              identity,
            )
          : intent.door === "schedule-read"
            ? owners.readSchedule(operation, payload, resolvedDoc)
            : intent.door === "family-read"
              ? owners.readFamily(
                  operation,
                  familyValue,
                  workKeySchema.parse(rawScope),
                  resolvedDoc,
                )
              : ports.readInstances(
                  sdkReadingSchema.parse({ kind: "sdk", ...instancesReading.input.parse(payload) }),
                );
      return executionOutcome(key, await run(eff));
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
        const m = await run(
          Effect.flatMap(fleet.roster, (r) =>
            resolveSessionInRoster(r, { session: target.selection }),
          ),
        );
        return { kind: "session", session: m.sessionId };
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
      : isTsOnlyOperationKey(operation) && !docTarget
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
          id: explicitActionId ?? randomUUID(),
          key: operation,
          target: admissionTarget,
          input: payload,
        }),
        identity,
        {
          wait: false,
          intentSha,
          ...(options?.sentAt !== undefined && { resent: true, sentAt: options.sentAt }),
        },
      ),
    );
    return executionOutcome(key, await settle(admitted));
  } catch (error) {
    if (error instanceof Refused) return refuseUnsent(error.problem, error.message);
    const refusal =
      error instanceof Error && (error as { notDispatched?: unknown }).notDispatched === true
        ? refusalSchema.safeParse((error as { refusal?: unknown }).refusal).data
        : undefined;
    if (refusal) return refuseUnsent(refusal.code, refusal.reason);
    return actRefusal("capability.failed", error instanceof Error ? error.message : String(error));
  }
}
