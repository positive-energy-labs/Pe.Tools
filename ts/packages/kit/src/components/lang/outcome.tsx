/**
 * What a verb did, after it did it: a short sentence spending existing meaning roles (busy ink-2,
 * receipt done, refused caution, advisory ink-2, error caution + squiggle). A refusal touched
 * nothing, so it is not damage and never wears the one alarm (SURFACE-PHILOSOPHY I2, swatch
 * "one alarm"); the Ban mark and the missing squiggle keep it apart from an error. Never wrap a lane of
 * these in an `ArtifactFrame`; it reports on a machine-operated object, it is not one.
 */
import {
  Ban,
  Check,
  Circle,
  Hand,
  Minus,
  Info,
  LoaderCircle,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";

import { tv } from "../../lib/tv";

import "./lang.css";

export const outcomeLineRecipe = tv({
  slots: {
    base: "grid grid-cols-[14px_minmax(0,auto)_minmax(0,1fr)] items-baseline gap-[7px] py-0.5 t-small [&>svg]:size-[11px] [&>svg]:self-center",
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
  /** What happened, in a person's words, coloured by kind. */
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

export const stepMarkRecipe = tv({
  base: "size-[11px] shrink-0",
  variants: {
    state: {
      queued: "text-ink-mute",
      busy: "animate-spin text-ink-2",
      receipt: "",
      refused: "",
      advisory: "text-ink-2",
      error: "",
    },
  },
});

export type StepMarkState = "queued" | OutcomeKind;

/**
 * One step's state in a list of steps (an install, a setup walk, a tool call), drawn in the outcome
 * vocabulary so a step and the line that reports it never disagree. `queued` is a muted dash (a
 * timetable's "not yet", never a ring that reads as a radio) that
 * holds the glyph's place, so a step that starts, lands or fails moves nothing beside it.
 */
export function StepMark({ state }: { state: StepMarkState }) {
  const Icon = state === "queued" ? Minus : OUTCOME_ICON[state];
  return (
    <Icon
      aria-hidden
      className={stepMarkRecipe({ state })}
      data-state={state}
      data-tone={state === "queued" ? undefined : OUTCOME_TONE[state]}
    />
  );
}

export type RunState = "working" | "waiting" | "failed" | "stopped" | "unread" | "done";

const RUN: Record<RunState, { says: string; mark: StepMarkState | LucideIcon; tone?: string }> = {
  working: { says: "Working", mark: "busy" },
  waiting: { says: "Waiting for you", mark: Hand, tone: "caution" },
  failed: { says: "Stopped with a problem", mark: "error" },
  stopped: { says: "Stopped", mark: "queued" },
  unread: { says: "Finished, not yet read", mark: Circle, tone: "done" },
  done: { says: "Finished", mark: "receipt" },
};

export const runSays = (state: RunState) => RUN[state].says;

/** A run's state from its phase; `unread` is the host's read fact for a finished run. */
export function runState(phase: string, unread = false): RunState | null {
  if (phase === "queued" || phase === "starting" || phase === "running") return "working";
  if (phase === "waiting") return "waiting";
  if (phase === "failed") return "failed";
  if (phase === "interrupted" || phase === "cancelled" || phase === "rolled_back") return "stopped";
  if (phase === "completed" || phase === "done") return unread ? "unread" : "done";
  return null;
}

/**
 * A run's state as one mark, never a word (owner, 2026-12-01: "completed should not be a word, it
 * should be icon"). Every surface that reports a run (thread rows, the chat head, the Desk, tool
 * rows) draws this, so a state looks the same wherever it appears. The words are its accessible
 * name and hover. `null` holds the place empty, so a row that settles moves nothing beside it.
 */
export function RunMark({ state, says }: { state: RunState | null; says?: string }) {
  const run = state && RUN[state];
  const label = run && (says ?? run.says);
  return (
    <span
      data-run-mark={state ?? undefined}
      className="inline-flex size-[1.2em] shrink-0 items-center justify-center"
      {...(label ? { role: "img", "aria-label": label, title: label } : {})}
    >
      {!run ? null : typeof run.mark === "string" ? (
        <StepMark state={run.mark} />
      ) : (
        <run.mark
          aria-hidden
          data-tone={run.tone}
          className={state === "unread" ? "size-[7px] fill-current" : "size-[11px]"}
        />
      )}
    </span>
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

export * from "./value-diff";
