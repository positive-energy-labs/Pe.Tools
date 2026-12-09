import { useId, type ReactNode } from "react";
import { useHint } from "../overlay/hint.tsx";
import { OutcomeLine } from "./button.tsx";
import { useSettle } from "./field.tsx";

const hinted = (text?: string | null) => text && { "data-hint": text, "aria-description": text };
const word = (v: unknown) => (v == null || v === "" ? "blank" : String(v as string));

/** Old → new; a missing value is a word, never zero. */
export const ValueDiff = (p: { from: unknown; to: unknown; unit?: string }) => (
  <span>
    <span className="text-ink-2">{word(p.from)}</span> → {word(p.to)}
    {p.unit && ` ${p.unit}`}
  </span>
);

type SwitchProps = {
  label: string;
  checked: boolean;
  /** A host write; the switch draws `next` until it settles, and a refusal beside it. */
  act: (next: boolean) => unknown;
  refusal?: string | null;
  says?: string;
};

export function Switch(p: SwitchProps & { row?: boolean }) {
  const [s, go] = useSettle<boolean>();
  const inert = !!p.refusal || s.busy !== undefined;
  return (
    <label className={p.row ? "flex items-start gap-2" : "inline-flex items-center gap-1.5"}>
      <input
        {...{
          type: "checkbox",
          role: "switch",
          checked: s.busy ?? p.checked,
          ...hinted(p.refusal),
        }}
        {...{ "aria-disabled": inert || undefined, "aria-busy": s.busy !== undefined || undefined }}
        onChange={(e) => inert || go(e.target.checked, () => p.act(e.target.checked))}
      />
      <span>
        {p.label}
        {p.says && <span className="block text-ink-2">{p.says}</span>}
      </span>
      {s.outcome && s.outcome.kind !== "ok" && <OutcomeLine {...s.outcome} />}
    </label>
  );
}
/** A switch with its sentence on a row of its own. */
export const SwitchRow = (p: SwitchProps) => <Switch {...p} row />;

/** The one exclusive choice among 2–5 options: a native radio group, arrow keys for free. */
export function Switcher<T extends string>(p: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; hint?: string }[];
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <fieldset data-control aria-label={p.label} className="px-0">
      {p.options.map((o) => (
        <label
          key={o.value}
          {...hinted(o.hint)}
          className="relative px-2 has-checked:bg-(--select)"
        >
          <input
            {...{ type: "radio", name, checked: o.value === p.value }}
            className="absolute inset-0 appearance-none"
            onChange={() => p.onChange(o.value)}
          />
          {o.label}
        </label>
      ))}
    </fieldset>
  );
}

/** A fact: an optional label and a mono value; dashed = estimated, not measured. */
export const Chip = (p: {
  label?: string;
  children: ReactNode;
  tone?: "caution" | "alarm" | "done" | "pea";
  hint?: string;
  dashed?: boolean;
}) => (
  <span
    {...(p.hint && useHint(p.hint))}
    data-tone={p.tone}
    className={`inline-flex items-baseline gap-1 rounded-(--radius) border border-line px-1 ${p.dashed ? "border-dashed" : ""}`}
  >
    {p.label && <span className="text-ink-2">{p.label}</span>}
    <span className="font-mono">{p.children}</span>
  </span>
);

/** Both empty stories carry their exit: nothing in scope, or filtered to nothing. */
export const Empty = (p: { story: "scope" | "filter"; exit: string; children: ReactNode }) => (
  <div role="status" data-story={p.story} className="grid place-content-center gap-1 p-gutter">
    <p>{p.children}</p>
    <p className="text-ink-2">{p.exit}</p>
  </div>
);
