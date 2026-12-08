/**
 * The ceremony surface for a write that leaves the page. It carries state, so it draws its own
 * `ArtifactFrame` (do not wrap it). With `onReasonChange` the reason is required before the verb
 * arms and stays visible; without it the strip is armed by being shown (a stop, a restart) and
 * `says` states the consequence. Commit is the only filled blue.
 */
import { RefreshCw, Upload, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { ArtifactFrame } from "@pe/kit/lang/artifact-frame";
import { FactChip } from "@pe/kit/lang/chip";
import { Button } from "@pe/kit/lang/button";
import { OutcomeDetails } from "@pe/kit/lang/outcome";
import "@pe/kit/lang/lang.css";

const BASE = "flex flex-col gap-[7px] border-l-2 px-[11px] py-[9px]";
const STATE_CLASS = {
  unarmed: `${BASE} border-line-2`,
  armed: `${BASE} border-commit commit-wash-artifact`,
  refused: `${BASE} border-alarm alarm-wash-artifact`,
} as const;

type ArmingState =
  /** Unarmed → armed, decided by whether a reason has been supplied. */
  | { phase: "arming" }
  /** The plan no longer matches the model. The only way forward is a fresh plan. */
  | { phase: "refused"; refusal: string; onReplan: () => void };

type Reason =
  /** Required before the verb arms; empty means unarmed. Stays visible and editable after. */
  | { reason: string; onReasonChange: (reason: string) => void }
  /** No reason to type: the strip is armed by being shown. */
  | { reason?: undefined; onReasonChange?: undefined };

type ArmingStripProps = Reason & {
  verb: string;
  target: string;
  count?: number;
  planHash?: string;
  facts?: ReactNode;
  says?: ReactNode;
  icon?: LucideIcon;
  state: ArmingState;
  onCommit: () => void;
  onCancel: () => void;
  cancelLabel?: string;
  busy?: boolean;
  refusal?: string | null;
  alternatives?: ReactNode;
};

const REASON_PLACEHOLDER = "Enter a reason to continue.";

export function ArmingStrip({
  verb,
  target,
  count,
  planHash,
  facts,
  says,
  icon = Upload,
  reason,
  onReasonChange,
  state,
  onCommit,
  onCancel,
  cancelLabel = "cancel",
  busy,
  refusal,
  alternatives,
}: ArmingStripProps) {
  if (state.phase === "refused") {
    const replan = "Make a new plan";
    return (
      <ArtifactFrame>
        <div className={STATE_CLASS.refused} data-phase="refused">
          <p className="m-0 max-w-[72ch] t-small" data-tone="alarm">
            The plan no longer matches Revit. Make a new plan to continue.
          </p>
          <OutcomeDetails detail={state.refusal} />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              label={replan}
              icon={RefreshCw}
              onClick={state.onReplan}
              reason="Checks Revit again before planning."
            >
              {replan}
            </Button>
          </div>
        </div>
      </ArtifactFrame>
    );
  }

  const armed = reason === undefined || reason.trim().length > 0;
  const writes = [
    count != null ? `${count} parameters` : null,
    planHash ? `against plan ${planHash}` : null,
  ].filter(Boolean);
  return (
    <ArtifactFrame>
      <div
        className={STATE_CLASS[armed ? "armed" : "unarmed"]}
        data-phase={armed ? "armed" : "unarmed"}
      >
        <div className="flex flex-wrap items-baseline gap-2">
          <span className="t-small t-upper tabular-nums" data-tone={armed ? "commit" : undefined}>
            {armed ? "Ready" : "Waiting for a reason"}
          </span>
          <span className="t-small font-semibold">{verb}</span>
          <span className="t-small t-upper tabular-nums">{target}</span>
          {planHash ? (
            <FactChip title="The plan this write was made against.">plan {planHash}</FactChip>
          ) : null}
          {count != null ? (
            <FactChip title="Parameters this write will touch, counted from the plan.">
              {count} params
            </FactChip>
          ) : null}
          {facts}
        </div>

        {onReasonChange ? (
          <input
            className="w-full border-0 border-l border-line-2 bg-on py-0.5 pr-0 pl-2 t-small text-ink italic placeholder:text-ink-mute"
            value={reason}
            onChange={(e) => onReasonChange(e.target.value)}
            placeholder={REASON_PLACEHOLDER}
            aria-label="reason for this write"
          />
        ) : null}
        {says != null ? <p className="m-0 max-w-[72ch] t-small text-ink-2">{says}</p> : null}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            kind="commit"
            label={verb}
            icon={icon}
            onClick={onCommit}
            busy={busy}
            reason={
              refusal ??
              (writes.length ? `Writes ${writes.join(" ")} into the live model` : `${verb} now`)
            }
            refusal={refusal ?? (armed ? null : REASON_PLACEHOLDER)}
          >
            {verb}
          </Button>
          {armed ? alternatives : null}
          {armed ? (
            <Button label={cancelLabel} onClick={onCancel} reason="Cancels this change.">
              {cancelLabel}
            </Button>
          ) : null}
          {armed && planHash ? (
            <span className="t-small t-upper tabular-nums">
              Check that the plan is current before continuing.
            </span>
          ) : null}
        </div>
      </div>
    </ArtifactFrame>
  );
}
