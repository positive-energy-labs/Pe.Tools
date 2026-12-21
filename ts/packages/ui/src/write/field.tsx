import { useEffect, useId, useRef, useState } from "react";
import type { InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from "react";
import { Popover } from "../overlay/popover.tsx";
import { OutcomeLine } from "./button.tsx";
import { settle, type Act, type Outcome } from "./command.ts";

/** Local pending for a control with no command name (cell, switch): busy until `fn` settles. */
export function useSettle<B>() {
  const [s, set] = useState<{ busy?: B; outcome?: Outcome | null }>({});
  const go = async (busy: B, fn: () => unknown) => {
    set({ busy });
    const outcome = await settle(fn);
    set({ outcome });
    return outcome;
  };
  return [s, go] as const;
}

/**
 * The one framed field: the frame shows at rest, carries the focus mark for its input, and holds the
 * unit (pressing it edits). Internal to `@pe/ui`: grid's inline editor wears it too.
 */
export const Field = (p: { unit?: string; damage?: boolean; children: ReactNode }) => (
  <label data-control data-damage={p.damage || undefined} className="min-w-0">
    {p.children}
    {p.unit && <span className="truncate text-ink-2">{p.unit}</span>}
  </label>
);

export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => (
  <Field>
    <input {...p} />
  </Field>
);
export const Textarea = (p: TextareaHTMLAttributes<HTMLTextAreaElement>) => (
  <Field>
    <textarea {...p} />
  </Field>
);

export interface CellProps {
  label: string;
  value: unknown;
  /** Revit's value now. If it moves while an edit is open or staged, the cell shows drift (the one alarm, L664). */
  model?: unknown;
  /** Unsaved (bold); Pea's stage wears the pea tone. */
  staged?: "human" | "pea" | "page" | "device";
  unit?: string;
  placeholder?: string;
  /** Read-only with this reason as its hint. */
  locked?: string | null;
  format?: (value: unknown) => string;
  /** A throw is a local refusal; nothing is committed. */
  parse?: (text: string) => unknown;
  onDraft?: (text: string) => void;
  /** Arrow keys at rest and Enter after a commit, for a table to move the cursor. */
  onNavigate?: (key: string) => void;
  /** Choice cells: list's menu face, mounted on edit only. */
  pick?: (choose: (value: unknown) => void) => ReactNode;
  /** Pending until this settles, even when the value comes back equal; a reject restores the draft. */
  commit: (value: unknown) => ReturnType<Act>;
}

/** A value in its frame. Click or Enter edits; Enter or blur commits; Escape restores. */
export function Cell(p: CellProps) {
  const [[draft, setDraft], [s, go]] = [useState<string | null>(null), useSettle<string>()];
  const [ref, id] = [useRef<HTMLInputElement>(null), useId()];
  const fmt = p.format ?? ((v) => (v == null ? "" : String(v as string)));
  const [shown, base] = [fmt(p.value), useRef(p.model)];
  if (draft === null && !p.staged) base.current = p.model; // the model the edit stands on
  const drift = p.model !== undefined && fmt(p.model) !== fmt(base.current);
  const hint = p.locked || (drift ? `Revit has ${fmt(p.model)}` : null);
  const save = async (text: string, value: () => unknown) => {
    setDraft(null);
    const o = await go(text, async () => p.commit(await value()));
    if (o && o.kind !== "ok") setDraft(text);
  };
  const commit = (text: string) => save(text, () => (p.parse ?? String)(text));
  const edit = () => p.locked || s.busy !== undefined || setDraft(shown);
  useEffect(() => {
    if (p.pick && draft !== null)
      document.getElementById(id)?.showPopover({ source: ref.current! });
  }, [p.pick && draft !== null]);
  const failed = draft !== null && s.outcome?.kind !== "ok" && s.outcome;
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <Field unit={p.unit} damage={drift}>
        <input
          {...{
            ref,
            placeholder: p.placeholder,
            "aria-label": p.label,
            "data-tone": p.staged === "pea" ? "pea" : undefined,
          }}
          {...{ "data-staged": p.staged, "aria-busy": !!s.busy || undefined }}
          {...(hint && { "data-hint": hint, "aria-description": hint })}
          aria-disabled={!!p.locked || undefined}
          readOnly={draft === null || !!p.pick}
          value={draft ?? s.busy ?? shown}
          onClick={edit}
          onChange={(e) => (setDraft(e.target.value), p.onDraft?.(e.target.value))}
          onBlur={() => draft !== null && !p.pick && commit(draft)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (draft === null && e.key === "Enter") return edit();
            // An arrow handed to the table moves no caret, so the selection never leaves the cell (G5).
            if (draft === null)
              return e.key.startsWith("Arrow") && p.onNavigate?.((e.preventDefault(), e.key));
            if (e.key === "Escape") setDraft(null);
            if (e.key === "Enter" && !p.pick)
              void commit(draft).then(() => p.onNavigate?.("Enter"));
          }}
        />
      </Field>
      {failed && <OutcomeLine {...failed} />}
      {p.pick && draft !== null && (
        <Popover id={id} label={p.label} trigger={() => null} onToggle={(o) => o || setDraft(null)}>
          {p.pick((v) => save(fmt(v), () => v))}
        </Popover>
      )}
    </span>
  );
}
