import { useCallback, useRef, useState } from "react";
import { z } from "zod";
import {
  writePreviewSchema,
  type ActionReceipt,
  type DetachedAction,
  type ExecutionTarget,
} from "@pe/agent-contracts";
import { submitAction } from "@pe/mcps/actions";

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
