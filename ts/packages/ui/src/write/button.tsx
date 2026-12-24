import { useEffect, useId, useRef, useState } from "react";
import type { ButtonHTMLAttributes as Attrs, ReactNode, Ref } from "react";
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

type Pass = Omit<Attrs<HTMLButtonElement>, "disabled" | "title" | "className" | "onClick" | "name">;
type Look = Pass & {
  label: string;
  children?: ReactNode;
  icon?: ReactNode;
  iconOnly?: boolean;
  kind?: "quiet" | "framed" | "commit";
  nav?: "back" | "forward" | "out";
  hint?: string;
  refusal?: string | null;
};
export type Plan = {
  sentence: string;
  rows: readonly ReactNode[];
  apply: Act;
  stale?: () => boolean;
};
type Local = { onPress?: () => void; busy?: boolean; pressed?: boolean };
type Shared = { name: CommandName } & (
  | { act: Act }
  | { plan: (input: unknown, by: Presser) => Promise<Plan | Outcome> | Plan | Outcome }
);
export type ButtonProps = Look & (Local | Shared);

const arrow = { back: "←", forward: "→", out: "↗" };
const own = /^(label|icon|iconOnly|kind|nav|hint|refusal|onPress|busy|pressed|name|act|plan)$/;

function Face(p: Look & Local & { ref?: Ref<HTMLButtonElement>; name?: CommandName }) {
  const hint = p.refusal || p.hint || (p.iconOnly ? p.label : "");
  const inert = !!p.refusal || p.busy;
  const face = (t: { interestfor?: string }) => (
    <button
      {...Object.fromEntries(Object.entries(p).filter(([k]) => !own.test(k)))}
      {...t}
      {...(p.name && { commandfor: "pe-commands", command: p.name })}
      {...{ ref: p.ref, type: p.type ?? "button", "aria-label": p.label }}
      aria-pressed={p.pressed}
      {...{ "aria-busy": p.busy || undefined, "aria-disabled": inert || undefined }}
      data-control={p.kind ?? "framed"}
      className="relative"
      onClick={(e) => (inert ? e.preventDefault() : p.onPress?.())}
    >
      <span className="inline-flex items-center gap-1">
        {p.nav === "back" && arrow.back}
        {p.icon}
        {!p.iconOnly && (p.children ?? p.label)}
        {p.nav && p.nav !== "back" && arrow[p.nav]}
      </span>
    </button>
  );
  return hint ? <Hint text={hint} trigger={face} /> : face({});
}

export const OutcomeDetails = (p: { detail?: string | null }) =>
  p.detail ? (
    <details className="open:basis-full">
      <summary className="cursor-pointer text-ink-2">why</summary>
      <pre className="font-mono whitespace-pre-wrap text-ink-2">{p.detail}</pre>
    </details>
  ) : null;

const blank = { kind: "advisory", text: "" } as const;
const tone: Record<string, string> = { ok: "done", refused: "caution", error: "caution" };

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
      <span
        {...{ "data-cut": "", tabIndex: p.text ? 0 : undefined }}
        className={p.kind === "error" ? "truncate underline decoration-wavy" : "truncate"}
      >
        {p.text}
      </span>
      <OutcomeDetails detail={p.detail} />
    </output>
  );
}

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
  const end = () => (ref.current?.focus(), setPlan(undefined));
  const act: Act =
    "act" in p
      ? p.act
      : async (input, by) => {
          if (plan && !plan.stale?.()) return show();
          const next = await p.plan(input, by);
          return "kind" in next ? next : setPlan(next);
        };
  const s = useEntry(p.name, { act, label: p.label, refusal: p.refusal });
  useEffect(() => plan && show(), [plan]);
  return (
    <>
      <Face {...p} {...{ ref, busy: !!s.busy, pressed: plan && true }} />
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
