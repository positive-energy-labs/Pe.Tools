import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import { Hint } from "../overlay/hint.tsx";
import { Popover } from "../overlay/popover.tsx";
import {
  run,
  useEntry,
  type Act,
  type CommandName,
  type Outcome,
  type Presser,
} from "./command.ts";

type Look = {
  label: string;
  icon?: ReactNode;
  iconOnly?: boolean;
  kind?: "quiet" | "framed" | "commit";
  nav?: "back" | "forward" | "out";
  /** Overlay's hint; a refusal or an icon-only label takes the same slot (COHESION 8). */
  hint?: string;
  refusal?: string | null;
};
/** The consumer's reviewed command supplies the body; Apply runs `apply` on the originating name. */
export type Plan = { sentence: string; rows: readonly ReactNode[]; apply: Act };
type Local = { onPress: () => void; busy?: boolean; pressed?: boolean; type?: "submit" };
type Shared = { name: CommandName } & (
  | { act: Act }
  | { plan: (input: unknown, by: Presser) => Promise<Plan | Outcome> | Plan | Outcome }
);
export type ButtonProps = Look & (Local | Shared);

const arrow = { back: "←", forward: "→", out: "↗" };

function Face(p: Look & Partial<Local> & { ref?: Ref<HTMLButtonElement>; command?: string }) {
  const hint = p.refusal || p.hint || (p.iconOnly ? p.label : "");
  const inert = !!p.refusal || p.busy;
  const face = (t: { interestfor?: string }) => (
    <button
      {...t}
      {...(p.command && { commandfor: "pe-commands", command: p.command })}
      {...{
        ref: p.ref,
        type: p.type ?? "button",
        "aria-label": p.label,
        "aria-pressed": p.pressed,
      }}
      {...{ "aria-busy": p.busy || undefined, "aria-disabled": inert || undefined }}
      data-control={p.kind ?? "framed"}
      className="relative"
      // aria-disabled keeps focus and the hint; a prevented click also stops the native command.
      onClick={(e) => (inert ? e.preventDefault() : p.onPress?.())}
    >
      <span className="inline-flex items-center gap-1">
        {p.nav === "back" && arrow.back}
        {p.icon}
        {!p.iconOnly && p.label}
        {p.nav && p.nav !== "back" && arrow[p.nav]}
      </span>
    </button>
  );
  return hint ? <Hint text={hint} trigger={face} /> : face({});
}

/** The thrown or long reason, one press away. */
export const OutcomeDetails = (p: { detail?: string | null }) =>
  p.detail ? (
    <details className="open:basis-full">
      <summary className="cursor-pointer text-ink-2">why</summary>
      <pre className="font-mono whitespace-pre-wrap text-ink-2">{p.detail}</pre>
    </details>
  ) : null;

const blank = { kind: "advisory", text: "" } as const;
const tone = {
  ok: "done",
  refused: "caution",
  error: "caution",
  advisory: undefined,
  busy: undefined,
};

/** The one outcome line: inline, never a toast; Pea's presses wear the pea word. */
export function OutcomeLine(
  p: Outcome | { kind: "busy"; text: string; detail?: never; by?: never },
) {
  return (
    <output
      {...{ role: p.kind === "error" ? "alert" : "status", "data-outcome": p.kind }}
      {...{ "data-tone": tone[p.kind], "aria-busy": p.kind === "busy" || undefined }}
      className="inline-flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1"
    >
      {p.by === "pea" && <span data-tone="pea">pea</span>}
      <span className="truncate">{p.text}</span>
      <OutcomeDetails detail={p.detail} />
    </output>
  );
}

/** Local press (`onPress`), or a named command the human, the tutorial and Pea press alike. */
export function Button(p: ButtonProps) {
  return "name" in p ? <Named {...p} /> : <Face {...p} />;
}

function Named(p: Look & Shared) {
  const [ref, id, [plan, setPlan]] = [useRef<HTMLButtonElement>(null), useId(), useState<Plan>()];
  const show = () => {
    const pop = document.getElementById(id);
    pop?.showPopover({ source: ref.current! });
    pop?.querySelector<HTMLElement>("[data-control=commit]")?.focus();
  };
  // Armed until apply or cancel (row 12): Escape or a click away only closes the review.
  const end = () => (ref.current?.focus(), setPlan(undefined));
  const act: Act =
    "act" in p
      ? p.act
      : async (input, by) => {
          if (plan) return show();
          const next = await p.plan(input, by);
          return "kind" in next ? next : setPlan(next);
        };
  const s = useEntry(p.name, { act, label: p.label, refusal: p.refusal });
  useEffect(() => plan && show(), [plan]);
  return (
    <>
      <Face {...p} {...{ ref, command: p.name, busy: !!s.busy, pressed: plan && true }} />
      {/* The slot is always there and takes the row's rest, so a landing outcome moves nothing (W7). */}
      <OutcomeLine {...(s.outcome ?? blank)} />
      {plan && (
        <Popover id={id} label={p.label} trigger={() => null}>
          <div className="grid max-w-sm gap-gutter p-gutter">
            <p>{plan.sentence}</p>
            <ul className="text-ink-2">
              {plan.rows.map((row, i) => (
                <li key={i}>{row}</li>
              ))}
            </ul>
            <div className="flex justify-end gap-1">
              <Button kind="quiet" label="cancel" onPress={end} />
              <Button
                {...{ kind: "commit", label: "apply", name: `${p.name}.apply` }}
                act={(_, by) => (end(), run(p.name, by, () => plan.apply(undefined, by)))}
              />
            </div>
          </div>
        </Popover>
      )}
    </>
  );
}
