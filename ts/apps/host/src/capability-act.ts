import {
  actionAdmissionSchema,
  actionControls,
  actionReceiptSchema,
  actWaitMs,
  canonicalRouteInput,
  capabilityActOutcomeSchema,
  dialogWords,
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
  routeAddress,
  scheduleReads,
  sdkReadingSchema,
  workHandleSchema,
  workKeySchema,
  type ActionReceipt,
  type Caller,
  type Capability,
  type CapabilityActOutcome,
  type CapabilityActRequest,
  type Command,
  type DocumentActTarget,
  type DocumentKey,
  type ExecutionTarget,
  type JsonValue,
  type Machine,
  type RefusalCode,
  type SdkSessionSelection,
} from "@pe/host-contracts/agent";
import { join } from "node:path";
import { withMintedContext } from "./page-identity.ts";
import { runPodScript } from "./pod-jobs.ts";
import { Effect, Option } from "effect";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SdkReading } from "./pe-services.ts";
import type { PlaceOpenIdentity } from "./shell-state.ts";

import { isReadEffect } from "@pe/host-contracts/contracts";
import { type HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  Refused,
  RunRegistry,
  provesNeverSent,
  resolveRoster,
  executionTargetScope,
  sha256Hex,
  writer,
  type ActionJournal,
  type RequestIdentityValue,
  type RevitFleet,
  type Sha256,
} from "@pe/host-core";
import { refusalSchema } from "@pe/host-internal/refused";
import { nativeDispatchDeclaration } from "@pe/host-internal/native-declaration";
import { commands, commandTarget, type SemanticActionKey } from "@pe/product-catalog/actions";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { productAdmissionPreflights } from "@pe/product-catalog/guides";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import type { RouteWorkspace } from "@pe/runtime";
import type { CallRouteOwners } from "./call-route.ts";
import { nextDoor } from "./http-problems.ts";
import { PackageDiscoveryExceeded } from "./pod-index.ts";
import { checkDocumentKind } from "./gateway-catalog.ts";

const refuse = (problem: RefusalCode, status: number, message: string) =>
  new Refused({ problem, status, message });

export const actRefusal = (
  code: RefusalCode,
  reason: string,
  actionId?: string,
): CapabilityActOutcome => ({
  kind: "refused",
  refused: true,
  code,
  reason,
  ...nextDoor(code),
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
      target: canonicalDoTarget(request.target),
      input: request.input ?? {},
    }),
  );

export function resolveOperationIntent(key: string) {
  if (Object.hasOwn(commands, key)) {
    const command: Command = commands[key as SemanticActionKey];
    return {
      door: "command" as const,
      needs: command.needs,
      mutates: command.effect === "command",
      takesDocument: command.takesDocument,
    };
  }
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

const behindDialog = (
  actionId: string,
  session: SdkSessionSelection,
  dialogs: Parameters<typeof dialogWords>[0],
) =>
  `Revit is showing ${dialogWords(dialogs)}, and this action waits behind it. It was sent once and is not lost. Nothing else runs in that Revit until the dialog is answered. See it with op:instances.read ${JSON.stringify({ read: "dialogs", session })}; op:instances.dialogs can dismiss a window in a Revit that Pe.Tools started. Once the dialog is answered the action continues by itself, and op:action.read ${JSON.stringify({ id: actionId })} returns its result.`;

function executionOutcome(key: string, raw: unknown, waiting?: string): CapabilityActOutcome {
  const receipt = actionReceiptSchema.safeParse(raw).data;
  if (!key.startsWith("revit:") || receipt?.state === "running")
    return capabilityActOutcomeSchema.parse({
      kind: "executed",
      result: receipt
        ? { kind: "receipt", receipt, ...(waiting && { waiting }) }
        : { kind: "immediate", data: raw ?? null },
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

type CapabilityActOptions = {
  readonly actionId?: string;
  readonly sentAt?: string;
  readonly timeoutMs?: number;
  readonly onResolvedTarget?: (target: ExecutionTarget) => void;
  readonly onNotDispatched?: () => void;
};

export type CapabilityActPorts = {
  readonly run: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
  readonly owners: CallRouteOwners;
  readonly fleet: RevitFleet["Service"];
  readonly journal: ActionJournal["Service"];
  readonly runs: RunRegistry["Service"];
  readonly workspace: RouteWorkspace;
  readonly machine?: () => Machine | null;
  readonly readInstances: (input: SdkReading) => Effect.Effect<unknown, unknown>;
  readonly pages: (scope: HostSessionScope) => Promise<readonly Capability[]>;
  readonly script: (
    key: string,
    scope: HostSessionScope,
    page?: string,
  ) => Promise<{ sourceBundle: unknown; podDirectory: string } | { problem: string } | undefined>;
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
  const scope = executionTargetScope(target);
  const refuseUnsent = (
    code: RefusalCode,
    reason: string,
    refusal: Pick<Refused, "mayHaveRun"> = {},
  ) => {
    if (provesNeverSent(refusal, options?.sentAt)) options?.onNotDispatched?.();
    return actRefusal(code, reason);
  };
  if (!kind) return refuseUnsent("capability.not-actionable", `'${key}' is not a Do key.`);
  let operation = key.slice(3);
  if (
    kind === "op" &&
    !Object.hasOwn(commands, operation) &&
    linkedCatalog().entries.get(operation)?.internal
  )
    return refuseUnsent(
      "capability.not-actionable",
      `Command '(none)' does not declare Internal leaf '${operation}'`,
    );

  const waitDialog = ({ id, target }: ActionReceipt) =>
    !ports.machine || (target.kind !== "session" && target.kind !== "document")
      ? Effect.never
      : Effect.gen(function* () {
          for (;;) {
            const s = (ports.machine!()?.revit.sessions ?? []).find((x) =>
              target.session
                ? x.attachment?.session === target.session
                : target.kind === "document" &&
                  x.attachment?.documents?.some((d) => d.key === target.key),
            );
            if (s?.row.dialogs?.length)
              return behindDialog(
                id,
                s.row.process ? { pid: s.row.process.pid } : { id: s.row.launchId },
                s.row.dialogs,
              );
            yield* Effect.sleep("1 second");
          }
        });

  const settle = async (row: ActionReceipt) => {
    if (row.state !== "running") return executionOutcome(key, row);
    const end = await run(
      Effect.race(journal.wait(row.id), waitDialog(row)).pipe(
        Effect.timeoutOption(Math.max(1, options?.timeoutMs ?? actWaitMs(key, row.input))),
        Effect.map(Option.getOrElse(() => row)),
      ),
    );
    return typeof end === "string" ? executionOutcome(key, row, end) : executionOutcome(key, end);
  };

  try {
    if (kind === "tool" || kind === "page") {
      await run(asWriter(identity, runs));
      if (!request.opening)
        return refuseUnsent("capability.open-failed", "Open the tool again with the current host.");
      const document = target?.kind === "document" ? documentKeySchema.parse(target.key) : null;
      if (caller.kind === "page" && document) {
        const match = resolveRoster(await run(fleet.roster), scope, "native");
        if (match instanceof Refused) throw match;
      }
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
      const ck = operation as keyof typeof actionControls;
      const { id } = actionControls[ck].input.parse(input);
      const receipt = await run(
        Effect.gen(function* () {
          if (ck === "action.cancel")
            return (yield* journal.cancel(id, yield* asWriter(identity, runs))).receipt;
          const [row] = yield* journal.read({ id });
          return (
            row ??
            (yield* refuse(
              "action.unknown",
              404,
              `Pe.Tools has no record of action '${id}'. It never arrived, or its history was cleared. Check the model before sending it again.`,
            ))
          );
        }),
      );
      return ck === "action.read" ? settle(receipt) : executionOutcome(key, receipt);
    }

    const cmd =
      kind === "op" && Object.hasOwn(commands, operation)
        ? commands[operation as SemanticActionKey]
        : undefined;
    const scriptInput = {
      ...(input.input !== undefined && { input: input.input }),
      ...(input.timeoutSeconds !== undefined && { timeoutSeconds: input.timeoutSeconds }),
      ...(input.rollback !== undefined && { rollback: input.rollback }),
      ...(input.allowIrreversible !== undefined && { allowIrreversible: input.allowIrreversible }),
    };
    const explicitActionId = options?.actionId ?? request.id;
    const intentSha = doRequestIntentSha(request);
    const preIntent = kind === "op" ? resolveOperationIntent(operation) : undefined;
    const isCommandLike =
      kind === "script" || kind === "revit" || !preIntent || preIntent.door === "command";

    if (explicitActionId && (isCommandLike || options?.sentAt !== undefined)) {
      const row = await run(
        journal.recover(explicitActionId, intentSha, caller, {
          ...(options?.sentAt !== undefined && { resent: true, sentAt: options.sentAt }),
        }),
      );
      if (row) return settle(row);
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
      if (ref.path.endsWith(".ts")) {
        return withMintedContext(caller, async (context) =>
          executionOutcome(
            key,
            await runPodScript(join(source.podDirectory, ref.path), {
              context,
              input: input.input,
              ...(typeof input.timeoutSeconds === "number" && {
                timeoutSeconds: input.timeoutSeconds,
              }),
            }),
          ),
        );
      }
      operation = "scripting.execute";
      payload = {
        sourcePath: ref.path,
        sourceBundle: source.sourceBundle,
        podDirectory: source.podDirectory,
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
    const takesDocument =
      "takesDocument" in intent && intent.takesDocument && target?.kind === "document";
    if (takesDocument || (intent.needs !== "nothing" && intent.needs !== "session")) {
      if (target?.kind !== "document")
        throw refuse(
          "target.missing",
          409,
          `'${key}' acts on one open document and none was named. Pass its documentKey from pe_find.`,
        );
      if (caller.kind === "page" && intent.mutates && !scope.documentFence)
        return refuseUnsent("stale-fence", "Read the document opening before acting.");
      if (caller.kind !== "page" && "fence" in target && target.fence) {
        resolvedDoc = {
          ...documentActTargetSchema.parse({ key: target.key, fence: target.fence }),
          ...(target.session && { session: target.session }),
        };
      } else {
        const roster = await run(fleet.roster);
        const resolved = resolveRoster(roster, scope, "native");
        if (resolved instanceof Refused || !resolved.document) {
          if (caller.kind === "page" && resolved instanceof Refused) throw resolved;
          const ambiguous = resolved instanceof Refused && resolved.problem === "ambiguous";
          throw refuse(
            ambiguous ? "target.ambiguous" : "target.closed",
            409,
            ambiguous
              ? `Document '${target.key}' is open more than once. Resend with documentKey and session set to one of: ${roster.documents
                  .filter((doc) => doc.act.key === target.key)
                  .map((doc) => doc.sessionId)
                  .join(", ")}.`
              : `Document '${target.key}' is not open in Revit. Call pe_find for the documents open now, or open it with op:instances.open and use its new documentKey.`,
          );
        }
        const doc = resolved.document;
        checkDocumentKind(intent.needs, doc);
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
      if (
        target?.kind === "sdk-session" ||
        (caller.kind === "page" && target?.kind === "document")
      ) {
        const m = resolveRoster(await run(fleet.roster), scope);
        if (m instanceof Refused) throw m;
        return { kind: "session", session: m.sessionId };
      }
      throw refuse("session-required", 409, `'${operation}' requires an exact Revit session`);
    };
    const admissionTarget: ExecutionTarget = cmd
      ? !docTarget &&
        cmd.needs === "session" &&
        !("target" in cmd && cmd.target) &&
        (target?.kind === "session" ||
          target?.kind === "sdk-session" ||
          (caller.kind === "page" && target?.kind === "document"))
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
          ...(kind === "revit" && { route: "capabilities.act" }),
          ...(options?.sentAt !== undefined && { resent: true, sentAt: options.sentAt }),
        },
      ),
    );
    return await settle(admitted);
  } catch (error) {
    if (error instanceof Refused) return refuseUnsent(error.problem, error.message, error);
    const refusal =
      error instanceof Error && (error as { notDispatched?: unknown }).notDispatched === true
        ? refusalSchema.safeParse((error as { refusal?: unknown }).refusal).data
        : undefined;
    if (refusal) return refuseUnsent(refusal.code, refusal.reason);
    return actRefusal("capability.failed", error instanceof Error ? error.message : String(error));
  }
}
