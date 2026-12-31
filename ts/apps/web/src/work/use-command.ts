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
  const init: RequestInit = { signal: AbortSignal.timeout(30_000) };
  let nativeKey: string | undefined;
  let started = performance.now();
  let response: Response;
  if (route === "actions.read") {
    response = await client.response(
      "actions.read",
      { query: { id: String(admission.input.id) } },
      init,
    );
  } else if (route === "action.cancel") {
    response = await client.response(
      "action.cancel",
      { body: httpRoutes["action.cancel"].body.parse(admission.input) },
      init,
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
      { ...init, headers },
    );
  } else if (route === familyReadingRoute || route === scheduleReadingRoute) {
    const { work, ...input } = admission.input;
    const scope =
      route === familyReadingRoute && command.key !== savedFamilyRead
        ? workHandleSchema.parse(work).key
        : undefined;
    const body = {
      key: command.key,
      input,
      target: admission.target.kind === "document" ? admission.target.key : undefined,
      ...(scope ? { scope } : {}),
    };
    response = await client.response(route, { body }, init);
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

export interface CommandRef {
  readonly key: string;
  readonly plan?: { readonly key: string };
}
export type CommandOutcome = {
  readonly targets?: ActionReceipt["targets"];
  readonly suggestionsWaiting?: number;
} & (
  | { readonly kind: "done"; readonly id: string; readonly result: unknown }
  | {
      readonly kind: "failed";
      readonly id: string;
      readonly error: string;
      readonly code?: string;
      readonly mayHaveRun?: true;
    }
  | { readonly kind: "detached"; readonly id: string }
);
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

type DirectAnswer = { readonly state: "answered"; readonly result: unknown };
export type SubmitCommand = (
  admission: Parameters<typeof submitAction>[0],
) => Promise<ActionReceipt | DetachedAction | DirectAnswer>;

export function outcomeOf(
  row: ActionReceipt | DetachedAction | DirectAnswer,
  id: string,
): CommandOutcome {
  if (row.state === "answered") return { kind: "done", id, result: row.result };
  if (row.state === "detached") return { kind: "detached", id: row.id };
  if (row.state === "succeeded")
    return {
      kind: "done",
      id: row.id,
      result: row.result,
      targets: row.targets,
      ...(row.suggestionsWaiting ? { suggestionsWaiting: row.suggestionsWaiting } : {}),
    };
  return {
    kind: "failed",
    id: row.id,
    targets: row.targets,
    ...(row.suggestionsWaiting ? { suggestionsWaiting: row.suggestionsWaiting } : {}),
    error: "error" in row ? row.error : `Command ${row.state}`,
    ...(row.refusal && { code: "code" in row.refusal ? row.refusal.code : row.refusal.kind }),
    ...(row.state === "unknown" ? { mayHaveRun: true } : {}),
  };
}

export async function sendOnce(
  key: string,
  target: ExecutionTarget,
  input: Record<string, unknown>,
  submit: SubmitCommand = submitAction,
): Promise<CommandOutcome> {
  const id = crypto.randomUUID();
  try {
    return outcomeOf(await submit({ id, key, target, input }), id);
  } catch (error) {
    const code = (error as { refusal?: { code?: string } })?.refusal?.code;
    const msg = error instanceof Error ? error.message : String(error);
    return { kind: "failed", id, error: msg, code };
  }
}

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
      const outcome = await sendOnce(key, target, input, submit);
      busy.current = false;
      return outcome;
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
        ? settle(outcome, {
            command,
            target,
            input: { ...input, previewRef: outcome.id },
            preview: preview.data,
          })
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
