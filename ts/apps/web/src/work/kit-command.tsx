import { useCallback, useMemo, useRef, useState } from "react";
import type { z } from "zod";
import type { ExecutionTarget, writePreviewSchema } from "@pe/agent-contracts";
import { Button } from "@pe/kit/lang/button";
import { OutcomeDetails, OutcomeLine } from "@pe/kit/lang/outcome";
import { PreviewAction, type PlanHandle, type WriteCell } from "@pe/kit/lang/write-action";
import { useCommand, type CommandOutcome, type CommandRef } from "./use-command";

// Kit's reviewed-command doors, kept only for the routes not yet on @pe/ui (pods, duct-systems,
// takeoffs, families; ADR 0069 strangler). `command-button.tsx` is the @pe/ui door; this file goes
// with the last of those routes.
export type WritePreviewValue = z.infer<typeof writePreviewSchema>;
export interface PresentedReview {
  readonly sentence: string | null;
  readonly rows: readonly string[];
  readonly cells?: readonly WriteCell[];
}

/**
 * Direct one-press command button over `useCommand()`, surfacing held notices (ADR 0038/0052)
 * and failures cleanly.
 */
export function CommandButton({
  command,
  label,
  target,
  input,
  refusal,
  onDone,
}: {
  readonly command: CommandRef;
  readonly label: string;
  readonly target: ExecutionTarget | null;
  readonly input: () => Record<string, unknown>;
  readonly refusal?: string | null;
  readonly onDone?: (outcome: CommandOutcome) => void;
}) {
  const cmd = useCommand();
  const [localError, setLocalError] = useState<string | null>(null);
  const effectiveRefusal = refusal ?? (target ? null : "Choose a document first");
  const run = async () => {
    if (!target) return;
    setLocalError(null);
    try {
      const payload = input();
      const outcome = await cmd.run(command, target, payload);
      onDone?.(outcome);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error));
    }
  };
  const failure = localError ?? (cmd.outcome?.kind === "failed" ? cmd.outcome.error : null);
  const held = cmd.outcome?.kind === "held" ? cmd.outcome.notice : null;
  return (
    <>
      <Button
        label={label}
        refusal={effectiveRefusal}
        busy={cmd.pending}
        onClick={() => void run()}
      >
        {label}
      </Button>
      {held ? <OutcomeLine kind="advisory" label={held} /> : null}
      {failure ? (
        <div>
          <span role="alert">The action didn’t finish.</span>
          <OutcomeDetails detail={failure} />
        </div>
      ) : null}
    </>
  );
}

/**
 * Adapt `useCommand()` into a kit `<PreviewAction>` handle (`plan` -> review -> `apply` / `cancel`),
 * supporting optional pre-plan staging (e.g. `rooms.partition`, `rooms.merge`, `takeoffs.adopt`,
 * `fans` `writeIntent`) and held notices.
 */
export function useReviewedCommand({
  command,
  label,
  target,
  refusal,
  prepare,
  present,
  onDone,
}: {
  readonly command: CommandRef;
  readonly label: string;
  readonly target: ExecutionTarget | null;
  readonly refusal?: string | null;
  readonly prepare?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly present?: (preview: WritePreviewValue) => PresentedReview;
  readonly onDone?: (outcome: CommandOutcome) => void;
}): PlanHandle & { readonly outcome: CommandOutcome | null } {
  const cmd = useCommand();
  const [localFailure, setLocalFailure] = useState<string | null>(null);
  const [view, setView] = useState<
    (PresentedReview & { readonly preview: unknown; readonly stale: boolean }) | null
  >(null);
  const presentRef = useRef(present);
  presentRef.current = present;
  const prepareRef = useRef(prepare);
  prepareRef.current = prepare;
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const plan = useCallback(async () => {
    if (!target) throw Error("Choose a document first");
    setLocalFailure(null);
    try {
      const input = (await prepareRef.current?.()) ?? {};
      const outcome = await cmd.plan(command, target, input);
      if (outcome.kind === "done") {
        const preview = outcome.result as WritePreviewValue;
        const formatted = presentRef.current
          ? presentRef.current(preview)
          : { sentence: `Apply ${label}`, rows: [] };
        const next = { ...formatted, preview, stale: false };
        setView(next);
        return next;
      }
      setView(null);
      if (outcome.kind === "held") setLocalFailure(outcome.notice);
      else if (outcome.kind === "failed") setLocalFailure(outcome.error);
      return null;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setLocalFailure(msg);
      setView(null);
      throw error;
    }
  }, [cmd, command, label, target]);

  const apply = useCallback(async () => {
    setLocalFailure(null);
    const outcome = await cmd.apply();
    setView(null);
    onDoneRef.current?.(outcome);
    if (outcome.kind === "done") return outcome.result;
    if (outcome.kind === "held") {
      setLocalFailure(outcome.notice);
      return outcome;
    }
    if (outcome.kind === "failed") {
      setLocalFailure(outcome.error);
      throw Error(outcome.error);
    }
    return outcome;
  }, [cmd]);

  const cancel = useCallback(() => {
    cmd.dismiss();
    setView(null);
    setLocalFailure(null);
  }, [cmd]);

  const failure =
    localFailure ??
    (cmd.outcome?.kind === "failed"
      ? cmd.outcome.error
      : cmd.outcome?.kind === "held"
        ? cmd.outcome.notice
        : null);

  return useMemo(
    () => ({
      pending: cmd.pending,
      refusal: refusal ?? (target ? null : "Choose a document first"),
      failure,
      read: () => (cmd.review ? view : null),
      plan,
      apply,
      cancel,
      outcome: cmd.outcome,
    }),
    [cmd.pending, cmd.review, cmd.outcome, refusal, target, failure, view, plan, apply, cancel],
  );
}

export function ReviewedCommandButton(props: Parameters<typeof useReviewedCommand>[0]) {
  const handle = useReviewedCommand(props);
  return <PreviewAction handle={handle} label={props.label} refusal={props.refusal} />;
}
