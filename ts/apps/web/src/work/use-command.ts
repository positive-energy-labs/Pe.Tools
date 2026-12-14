import { useCallback, useRef, useState } from "react";
import { z } from "zod";
import {
  actionReceiptSchema,
  documentKeySchema,
  familyReadingRoute,
  savedFamilyRead,
  scheduleReadingRoute,
  workHandleSchema,
  writePreviewSchema,
  type ActionReceipt,
  type DetachedAction,
  type ExecutionTarget,
} from "@pe/host-contracts/agent";
import { commandTable } from "@pe/host-contracts/agent/command-axes";
import { handle, type CommandHandle } from "@pe/host-contracts/agent/handle";
import { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import type { ActionAdmission } from "@pe/host-contracts/agent/semantic-actions";
import { isReadEffect } from "@pe/host-contracts/contracts";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/operation-types";
import { submitAction } from "@pe/product-catalog/client/actions";
import { opResponseSchema } from "#/host/catalog-client";
import { peClient } from "#/host/pe-client";

const isCommandKey = (key: string): key is keyof typeof commandTable =>
  Object.hasOwn(commandTable, key);

/** Send a command over whichever transport its contract handle declares (journal or direct read/control). */
export async function submitCommand(
  admission: ActionAdmission,
  client: Pick<typeof peClient, "response"> = peClient,
): Promise<ActionReceipt | DetachedAction | DirectAnswer> {
  if (!isCommandKey(admission.key)) throw Error(`Unknown command: ${admission.key}`);
  return sendCommand(handle(admission.key), admission, client);
}

async function sendCommand(
  command: CommandHandle,
  admission: ActionAdmission,
  client: Pick<typeof peClient, "response">,
): Promise<ActionReceipt | DetachedAction | DirectAnswer> {
  if (command.key !== admission.key) throw Error("Handle and admission command differ");
  if (command.via === "command") return submitAction(admission);
  const route = command.via.route;
  const signal = AbortSignal.timeout(30_000);
  let nativeKey: string | undefined;
  let started = performance.now();
  let response: Response;
  if (route === "actions.read") {
    response = await client.response(
      "actions.read",
      { query: { id: String(admission.input.id) } },
      { signal },
    );
  } else if (route === "action.cancel") {
    response = await client.response(
      "action.cancel",
      { body: httpRoutes["action.cancel"].body.parse(admission.input) },
      { signal },
    );
  } else if (route === "operation.call") {
    const op = z.object({ key: z.string(), effect: z.string() }).parse(admission.input.op);
    if (!isReadEffect(op.effect)) throw Error(`${command.key} requires a native Read`);
    nativeKey = op.key;
    const headers: Record<string, string> = {};
    if (admission.target.kind === "document") {
      if (!admission.target.key) throw Error("A native document read requires a document key");
      headers[HOST_RPC_DOCUMENT_KEY_HEADER] = encodeURIComponent(admission.target.key);
    } else if (admission.target.kind === "session")
      headers[HOST_RPC_BRIDGE_SESSION_HEADER] = admission.target.session;
    started = performance.now();
    response = await client.response(
      "operation.call",
      { body: { key: op.key, request: admission.input.request } },
      { headers, signal },
    );
  } else if (route === familyReadingRoute || route === scheduleReadingRoute) {
    const { work, ...input } = admission.input;
    const scope =
      route === familyReadingRoute && command.key !== savedFamilyRead
        ? workHandleSchema.parse(work).key
        : undefined;
    response = await client.response(
      route,
      {
        body: {
          key: command.key,
          input,
          target: admission.target.kind === "document" ? admission.target.key : undefined,
          ...(scope ? { scope } : {}),
        },
      },
      { signal },
    );
  } else throw Error(`Unsupported command transport: ${route}`);
  const result = await response.json();
  if (!response.ok)
    throw Error(
      typeof result?.error === "string"
        ? result.error
        : (result?.error?.message ?? `Command refused (${response.status})`),
    );
  if (route === "action.cancel")
    return { state: "answered", result: actionReceiptSchema.parse(result) };
  if (route === "actions.read") {
    const row = actionReceiptSchema
      .array()
      .parse(result)
      .find((item) => item.id === admission.input.id);
    if (!row) throw Error("Original action not found");
    return { state: "answered", result: row };
  }
  if (nativeKey === undefined) return { state: "answered", result };
  const resolvedKey = response.headers.get("x-pe-resolved-document-key");
  return {
    state: "answered",
    result: {
      kind: "value",
      value: (await opResponseSchema(nativeKey)).parse(result),
      elapsedMs: Math.round(performance.now() - started),
      op: nativeKey,
      request: admission.input.request,
      document: resolvedKey ? documentKeySchema.parse(decodeURIComponent(resolvedKey)) : null,
    },
  };
}

/** The part of a command handle this hook reads. A command with a `plan` is reviewed before it applies. */
export interface CommandRef {
  readonly key: string;
  readonly plan?: { readonly key: string };
}
export type CommandOutcome =
  | { readonly kind: "done"; readonly id: string; readonly result: unknown }
  /** The host kept the act for the person (ADR 0038, ADR 0052); `notice` is its own sentence. */
  | { readonly kind: "held"; readonly id: string; readonly notice: string }
  | { readonly kind: "failed"; readonly id: string; readonly error: string }
  /** This tab stopped waiting. The command is not cancelled and History keeps its receipt. */
  | { readonly kind: "detached"; readonly id: string };
/** A plan the host answered, kept until it is applied or dismissed. */
export interface CommandReview {
  readonly command: CommandRef;
  readonly target: ExecutionTarget;
  readonly input: Record<string, unknown>;
  readonly preview: z.infer<typeof writePreviewSchema>;
}
interface CommandState {
  readonly pending: boolean;
  readonly review: CommandReview | null;
  readonly outcome: CommandOutcome | null;
}

/** A command its handle sends outside the journal (a native read, a receipt control) answers at once, with no receipt. */
type DirectAnswer = { readonly state: "answered"; readonly result: unknown };
/** The send door: the journal's own (`submitAction`), or one that picks the transport from the command's handle. */
export type SubmitCommand = (
  admission: Parameters<typeof submitAction>[0],
) => Promise<ActionReceipt | DetachedAction | DirectAnswer>;

function outcomeOf(row: ActionReceipt | DetachedAction | DirectAnswer, id: string): CommandOutcome {
  if (row.state === "answered") return { kind: "done", id, result: row.result };
  if (row.state === "detached") return { kind: "detached", id: row.id };
  if (row.refusal?.kind === "held")
    return { kind: "held", id: row.id, notice: row.refusal.message };
  if (row.state === "succeeded") return { kind: "done", id: row.id, result: row.result };
  return { kind: "failed", id: row.id, error: "error" in row ? row.error : `Command ${row.state}` };
}

/**
 * Send host commands from a plain component: `run` a direct command, or `plan` a reviewed one and
 * `apply` exactly the input that was reviewed. One command at a time per hook.
 */
export function useCommand(submit: SubmitCommand = submitAction) {
  const [state, setState] = useState<CommandState>({ pending: false, review: null, outcome: null });
  const held = useRef<CommandReview | null>(null);
  const busy = useRef(false);
  const send = useCallback(
    async (key: string, target: ExecutionTarget, input: Record<string, unknown>) => {
      if (busy.current) throw Error("Command already pending");
      busy.current = true;
      held.current = null;
      setState({ pending: true, review: null, outcome: null });
      const id = crypto.randomUUID();
      try {
        return outcomeOf(await submit({ id, key, target, input }), id);
      } catch (error) {
        // A refused admission: the host's sentence is the error's message.
        return {
          kind: "failed",
          id,
          error: error instanceof Error ? error.message : String(error),
        } as const;
      } finally {
        busy.current = false;
      }
    },
    [submit],
  );
  const settle = (outcome: CommandOutcome, review: CommandReview | null = null) => {
    held.current = review;
    setState({ pending: false, review, outcome: review ? null : outcome });
    return outcome;
  };
  const run = useCallback(
    async (command: CommandRef, target: ExecutionTarget, input: Record<string, unknown> = {}) =>
      settle(await send(command.key, target, input)),
    [send],
  );
  const plan = useCallback(
    async (command: CommandRef, target: ExecutionTarget, input: Record<string, unknown> = {}) => {
      if (!command.plan) throw Error(`${command.key} has no plan: run it`);
      const outcome = await send(command.plan.key, target, input);
      if (outcome.kind !== "done") return settle(outcome);
      const preview = writePreviewSchema.safeParse(outcome.result);
      return preview.success
        ? settle(outcome, { command, target, input, preview: preview.data })
        : settle({ kind: "failed", id: outcome.id, error: "The plan is not a write preview" });
    },
    [send],
  );
  const apply = useCallback(async () => {
    const review = held.current;
    if (!review) throw Error("Nothing is planned: plan it again");
    return settle(await send(review.command.key, review.target, review.input));
  }, [send]);
  const dismiss = useCallback(() => {
    held.current = null;
    setState((current) => ({ ...current, review: null }));
  }, []);
  return { ...state, run, plan, apply, dismiss };
}
