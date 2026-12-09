import {
  Ban,
  Check,
  Circle,
  Hand,
  Info,
  LoaderCircle,
  Minus,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";

import { cn } from "../../lib/utils";

import "./lang.css";

export type OutcomeKind = "busy" | "receipt" | "refused" | "advisory" | "error";

const OUTCOME: Record<
  OutcomeKind,
  { icon: LucideIcon; tone?: "done" | "caution"; base?: string; iconClass?: string; label?: string }
> = {
  busy: { icon: LoaderCircle, base: "text-ink-2", iconClass: "animate-spin" },
  receipt: { icon: Check, tone: "done" },
  refused: { icon: Ban, tone: "caution" },
  advisory: { icon: Info, base: "text-ink-2" },
  error: {
    icon: TriangleAlert,
    tone: "caution",
    label: "decoration-caution underline decoration-wavy underline-offset-3",
  },
};

export interface OutcomeLineProps {
  kind: OutcomeKind;
  label: string;
  says?: string;
  detail?: string | null;
}

export function OutcomeLine({ kind, label, says, detail }: OutcomeLineProps) {
  const meta = OUTCOME[kind];
  const Icon = meta.icon;
  return (
    <>
      <div
        className={cn(
          "grid grid-cols-[14px_minmax(0,auto)_minmax(0,1fr)] items-baseline gap-[7px] py-0.5 t-small [&>svg]:size-[11px] [&>svg]:self-center",
          meta.base,
        )}
        data-kind={kind}
        data-tone={meta.tone}
        role={kind === "refused" || kind === "error" ? "alert" : "status"}
      >
        <Icon className={meta.iconClass} />
        <span className={meta.label}>{label}</span>
        {says != null ? (
          <span className="overflow-hidden text-ellipsis whitespace-nowrap t-small text-ink-2">
            {says}
          </span>
        ) : (
          <span />
        )}
      </div>
      <OutcomeDetails detail={detail} />
    </>
  );
}

type StepMarkState = "queued" | OutcomeKind;

function StepMark({ state }: { state: StepMarkState }) {
  const meta = state === "queued" ? null : OUTCOME[state];
  const Icon = meta?.icon ?? Minus;
  return (
    <Icon
      aria-hidden
      className={cn(
        "size-[11px] shrink-0",
        state === "queued" ? "text-ink-mute" : meta?.base,
        meta?.iconClass,
      )}
      data-state={state}
      data-tone={meta?.tone}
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
