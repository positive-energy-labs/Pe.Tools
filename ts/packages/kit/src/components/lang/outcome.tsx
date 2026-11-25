/**
 * What a verb did, after it did it: coloured mono text spending existing meaning roles (busy ink-2,
 * receipt done, refused caution, advisory ink-2, error caution + squiggle). A refusal touched
 * nothing, so it is not damage and never wears the one alarm (SURFACE-PHILOSOPHY I2, swatch
 * "one alarm"); the Ban mark and the missing squiggle keep it apart from an error. Never wrap a lane of
 * these in an `ArtifactFrame`; it reports on a machine-operated object, it is not one.
 */
import { Ban, Check, Info, LoaderCircle, TriangleAlert, type LucideIcon } from "lucide-react";

import { tv } from "../../lib/tv";

import "./lang.css";

export const outcomeLineRecipe = tv({
  slots: {
    base: "grid grid-cols-[14px_minmax(0,auto)_minmax(0,1fr)] items-baseline gap-[7px] py-0.5 face-mono t-small tracking-[0.02em] [&>svg]:size-[11px] [&>svg]:self-center",
    icon: "",
    label: "",
    // A sentence, not a section head (t-upper) or a locked value (italic): ADR 0004, ledger 2026-08-16.
    says: "overflow-hidden text-ellipsis whitespace-nowrap t-small text-ink-2",
  },
  variants: {
    state: {
      busy: { base: "text-ink-2", icon: "animate-spin" },
      receipt: { base: "" },
      refused: { base: "" },
      advisory: { base: "text-ink-2" },
      error: {
        base: "",
        label: "decoration-caution underline decoration-wavy underline-offset-3",
      },
    },
  },
});

export type OutcomeKind = "busy" | "receipt" | "refused" | "advisory" | "error";

const OUTCOME_TONE: Partial<Record<OutcomeKind, "done" | "caution">> = {
  receipt: "done",
  refused: "caution",
  error: "caution",
};

const OUTCOME_ICON: Record<OutcomeKind, LucideIcon> = {
  busy: LoaderCircle,
  receipt: Check,
  refused: Ban,
  advisory: Info,
  error: TriangleAlert,
};

export interface OutcomeLineProps {
  kind: OutcomeKind;
  /** What happened, in machine terms — mono, tabular, coloured by kind. */
  label: string;
  /** What it means, in a person's terms: secondary ink, clamped to one line. */
  says?: string;
  detail?: string | null;
}

export function OutcomeLine({ kind, label, says, detail }: OutcomeLineProps) {
  const Icon = OUTCOME_ICON[kind];
  const slots = outcomeLineRecipe({ state: kind });
  return (
    <>
      <div
        className={slots.base()}
        data-kind={kind}
        data-tone={OUTCOME_TONE[kind]}
        role={kind === "refused" || kind === "error" ? "alert" : "status"}
      >
        <Icon className={slots.icon()} />
        <span className={slots.label()}>{label}</span>
        {says != null ? <span className={slots.says()}>{says}</span> : <span />}
      </div>
      <OutcomeDetails detail={detail} />
    </>
  );
}

export function OutcomeDetails({ detail }: { detail?: string | null }) {
  if (!detail) return null;
  return (
    <details className="min-w-0 whitespace-normal t-small text-ink-2">
      <summary>Technical details</summary>
      <pre className="m-0 whitespace-pre-wrap wrap-anywhere">{detail}</pre>
    </details>
  );
}
