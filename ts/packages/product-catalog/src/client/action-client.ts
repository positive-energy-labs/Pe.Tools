import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { readPeError } from "@pe/host-contracts/pe-api";
import { z } from "zod";
import {
  contextFetch as fetch,
  readOutbox,
  writeOutbox,
  type InvocationRecord,
} from "@pe/runtime/context";
import {
  canonicalRouteInput,
  refusalAnswerSchema,
  actionAdmissionSchema,
  ADMISSION_RESEND_HEADER,
  actionReceiptSchema,
  type ActionAdmission,
  type ActionReceipt,
  type DetachedAction,
} from "@pe/host-contracts/agent";
import { commands, type SemanticActionKey } from "../product-actions.generated.ts";

async function refusedAdmission(response: Response) {
  const problem = await readPeError(response);
  const notDispatched =
    (problem.details as { notDispatched?: unknown } | null)?.notDispatched === true;
  const typed = z
    .object({
      refusal: refusalAnswerSchema.extend({ remedy: z.string().optional() }),
    })
    .safeParse(problem.details);
  if (!typed.success)
    return Object.assign(Error(problem.message), {
      notDispatched,
    });
  const { reason, remedy } = typed.data.refusal;
  const said = remedy && !reason.includes(remedy) ? `${reason} ${remedy}` : reason;
  return Object.assign(Error(said), {
    refusal: typed.data.refusal,
    notDispatched,
  });
}

const retained = new Map<string, InvocationRecord>();
function getRetained(slot: string): InvocationRecord | undefined {
  return readOutbox(slot);
}
function retain(slot: string, value?: InvocationRecord) {
  writeOutbox(slot, value);
  if (value) retained.set(slot, structuredClone(value));
  else retained.delete(slot);
}
const terminal = (row: ActionReceipt) => row.state !== "running";
function commandInput(key: string, input: Record<string, unknown>) {
  return Object.hasOwn(commands, key)
    ? commands[key as SemanticActionKey].input.parse(input)
    : input;
}

async function assertIdentity(
  admission: ActionAdmission | ActionReceipt,
  row: Pick<ActionReceipt, "id" | "key" | "input">,
) {
  const retained = "state" in admission;
  if (
    row.id !== admission.id ||
    row.key !== admission.key ||
    canonicalRouteInput(retained ? row.input : await commandInput(row.key, row.input)) !==
      canonicalRouteInput(
        retained ? admission.input : await commandInput(admission.key, admission.input),
      )
  )
    throw Error(`Action '${admission.id}' returned a receipt for a different intent`);
}
function transportLost(error: unknown) {
  if (error instanceof z.ZodError || (error as { receiptRejected?: boolean })?.receiptRejected)
    throw error;
  return undefined;
}
function forget(slot: string, id: string) {
  if (getRetained(slot)?.id === id) retain(slot);
}
type ActionObserver = (
  id: string,
  base: string,
  accept: (row: ActionReceipt) => void,
  fail: (error: Error) => void,
) => () => void;
let actionObserver: ActionObserver | undefined;
export function bindActionObserver(observer: ActionObserver): () => void {
  if (actionObserver) throw Error("Action completion already has an observer");
  actionObserver = observer;
  return () => {
    if (actionObserver === observer) actionObserver = undefined;
  };
}

export async function readAction(id: string, base = "", signal?: AbortSignal, wait?: number) {
  const response = await createPeClient(base, fetch).response(
    "actions.read",
    { query: { id, ...(wait ? { wait: String(wait) } : {}) } },
    { signal },
  );
  if (!response.ok)
    throw Object.assign(Error(`Action recovery failed (${response.status})`), {
      receiptRejected: true,
    });
  const row = actionReceiptSchema.array().parse(await response.json())[0];
  if (row && row.id !== id)
    throw Object.assign(Error(`Action '${id}' returned a different receipt id`), {
      receiptRejected: true,
    });
  return row;
}

export async function submitAction(
  admission: ActionAdmission,
  base = "",
  waitMs = Infinity,
): Promise<ActionReceipt | DetachedAction> {
  const slot = `pe-action:${base}:${admission.id}:${canonicalRouteInput(null)}`;
  admission = structuredClone(actionAdmissionSchema.parse(admission));
  const retainedAdmission = {
    ...admission,
    input: await commandInput(admission.key, admission.input),
  };
  const prior = getRetained(slot);
  if (
    prior?.admission &&
    canonicalRouteInput(prior.admission) !== canonicalRouteInput(retainedAdmission)
  )
    throw Error(`Action '${prior.id}' has an unacknowledged immutable request`);
  let resent = prior?.admission !== undefined;
  const sentAt = prior?.admission ? prior.sentAt : new Date().toISOString();
  retain(slot, { id: admission.id, admission: retainedAdmission, sentAt });
  const deadline = Date.now() + waitMs;
  let row: ActionReceipt | undefined;
  let acceptance: DetachedAction["acceptance"] = "unknown";
  while (!row) {
    let response: Response;
    try {
      response = await createPeClient(base, fetch).response(
        "actions.admit",
        { body: admission },
        {
          signal: AbortSignal.timeout(Math.max(1, Math.min(30_000, deadline - Date.now()))),
          ...(resent ? { headers: { [ADMISSION_RESEND_HEADER]: sentAt ?? "" } } : {}),
        },
      );
    } catch {
      resent = true;
      row = await readAction(admission.id, base, AbortSignal.timeout(5000)).catch(transportLost);
      if (row) await assertIdentity(admission, row);
      if (!row) {
        if (Date.now() >= deadline)
          return { state: "detached", id: admission.id, key: admission.key, acceptance };
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      continue;
    }
    if (!response.ok) {
      const refusal = await refusedAdmission(response);
      if (response.status < 500 && refusal.notDispatched) forget(slot, admission.id);
      throw refusal;
    }
    row = actionReceiptSchema.parse(await response.json());
    await assertIdentity(admission, row);
  }
  acceptance = "admitted";
  retain(slot, { id: admission.id });
  const result = await waitForAction(
    admission.id,
    base,
    Math.max(0, deadline - Date.now()),
    undefined,
    row,
  );
  if (result.state !== "detached" && terminal(result)) forget(slot, admission.id);
  return result;
}

export async function waitForAction(
  id: string,
  base = "",
  waitMs = Infinity,
  signal?: AbortSignal,
  initial?: ActionReceipt,
): Promise<ActionReceipt | DetachedAction> {
  const deadline = Date.now() + waitMs;
  let row = initial ?? (await readAction(id, base, signal));
  if (!row) throw Error(`Action '${id}' has no retained receipt`);
  if (actionObserver && row.state === "running" && Date.now() < deadline) {
    const original = row;
    const observer = actionObserver;
    const deadlineSignal = Number.isFinite(waitMs)
      ? AbortSignal.timeout(Math.max(1, waitMs))
      : undefined;
    const abort =
      signal && deadlineSignal
        ? AbortSignal.any([signal, deadlineSignal])
        : (signal ?? deadlineSignal);
    return await new Promise<ActionReceipt | DetachedAction>((resolve, reject) => {
      let unsubscribe = () => {};
      let settled = false;
      const finish = (complete: () => void) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        abort?.removeEventListener("abort", interrupted);
        complete();
      };
      const interrupted = () =>
        finish(() =>
          signal?.aborted
            ? reject(signal.reason)
            : resolve({ state: "detached", id, key: original.key, acceptance: "admitted" }),
        );
      abort?.addEventListener("abort", interrupted, { once: true });
      if (abort?.aborted) return interrupted();
      const release = observer(
        id,
        base,
        async (next) => {
          try {
            await assertIdentity(original, next);
            if (next.state !== "running") finish(() => resolve(next));
          } catch (error) {
            finish(() => reject(error));
          }
        },
        (error) => finish(() => reject(error)),
      );
      if (settled) release();
      else unsubscribe = release;
    });
  }
  while (row.state === "running") {
    if (Date.now() >= deadline)
      return { state: "detached", id, key: row.key, acceptance: "admitted" };
    const timeout = Math.max(1, Math.min(25_000, deadline - Date.now()));
    try {
      const next = await readAction(
        id,
        base,
        signal
          ? AbortSignal.any([signal, AbortSignal.timeout(timeout + 1000)])
          : AbortSignal.timeout(timeout + 1000),
        timeout,
      );
      if (!next) throw Error(`Action '${id}' lost its durable receipt`);
      row = next;
    } catch (error) {
      if (Date.now() >= deadline)
        return { state: "detached", id, key: row.key, acceptance: "admitted" };
      if (signal?.aborted || !(error instanceof Error) || error.name !== "TimeoutError")
        throw error;
    }
  }
  return row;
}
const STILL_RUNNING =
  "This action is still running; it has not failed. It was sent once: do not send it again.";
const nextDoors = (id: string) => ({
  read: { key: "op:action.read", input: { id }, timeoutSeconds: 300 },
  stop: { key: "op:action.cancel", input: { id } },
});
export function runningForModel(
  row: Extract<ActionReceipt, { state: "running" }>,
  waiting?: string,
) {
  return {
    state: row.state,
    message: STILL_RUNNING,
    ...(waiting && { waiting }),
    ...(row.cancellationRequested && { stopRequested: true }),
    actionId: row.id,
    elapsedSeconds: Math.round((Date.now() - Date.parse(row.startedAt)) / 1000),
    ...(row.key === "scripting.execute" && { limitSeconds: scriptLimitSeconds(row.input) }),
    ...nextDoors(row.id),
  };
}
export class ActionResultError extends Error {
  readonly action: ActionReceipt | DetachedAction;
  constructor(action: ActionReceipt | DetachedAction, waiting?: string) {
    const { read, stop } = nextDoors(action.id);
    super(
      `${action.id}: ${action.state}: ${
        "error" in action
          ? action.error
          : `${
              action.state === "detached" && action.acceptance === "unknown"
                ? "Pe.Tools did not answer, so this action may be running. Do not send a new one."
                : STILL_RUNNING
            }${waiting ? ` ${waiting}` : ""} Read it with ${read.key} ${JSON.stringify(read.input)}; stop it with ${stop.key} ${JSON.stringify(stop.input)}.`
      }`,
    );
    this.action = action;
  }
}
export const RECEIPT_RELAY_BYTES = 16_000;
export function receiptForModel(row: unknown): unknown {
  const size = (value: unknown) => JSON.stringify(value ?? null).length;
  if (!row || typeof row !== "object" || size(row) <= RECEIPT_RELAY_BYTES) return row;
  const receipt = row as {
    id?: string;
    steps?: Record<string, unknown>[];
    consumes?: Record<string, unknown>[];
    prepared?: unknown;
  };
  return {
    ...receipt,
    ...(receipt.steps && {
      steps: receipt.steps.map(({ input, result, ...step }) => ({
        ...step,
        omittedBytes: size(input) + size(result),
      })),
    }),
    ...(receipt.consumes && {
      consumes: receipt.consumes.map(({ bytesBase64: _, ...fact }) => fact),
    }),
    ...(receipt.prepared !== undefined && { prepared: { omittedBytes: size(receipt.prepared) } }),
    relay: `This receipt is ${size(row)} bytes in the journal (action ${receipt.id}), over the ${RECEIPT_RELAY_BYTES}-byte relay trigger, so step inputs and results, the prepared value and consumed bytesBase64 are cut from this copy. The result, input, recovery and consumed Work facts are whole.`,
  };
}
export function actionResult(row: ActionReceipt | DetachedAction): unknown {
  if (row.state !== "succeeded") throw new ActionResultError(row);
  return row.targets
    ? { ...(row.result as object), targets: row.targets, actionId: row.id }
    : row.result;
}

export const inspectRetainedActions = () => structuredClone([...retained.values()]);
const scriptLimitSeconds = ({ timeoutSeconds }: Record<string, unknown> = {}) =>
  typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? Math.min(timeoutSeconds, 3600) : 600;
